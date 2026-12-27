import path from 'node:path';
import {
  DEFAULT_NPM_VISIBILITY_POLL_INTERVAL_MS,
  type NpmRegistryFetch,
} from '../npm/contracts.ts';
import { parseWorkflowRunId, watchWorkflowRun } from '../transports/workflow-run.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';
import type {
  LibraryGithubRelease,
  LibraryNpmTrigger,
  ResolvedLibraryPackage,
} from './contract.ts';
import { releaseOnGithub, taggedCommit } from './forge-stages.ts';
import {
  allPackagesAccepted,
  defaultRegistryFetch,
  NPM_VISIBILITY_TIMEOUT_MS,
  namedLibraryPackages,
  type RegistryHasVersion,
  registryHasVersion,
  waitForAcceptedRegistryArchives,
} from './npm-registry-wait.ts';
import { requireGreenWorkflowRun } from './proofs.ts';

function workflowPublishesGithubRelease(
  githubRelease: LibraryGithubRelease | undefined,
): boolean {
  return (
    githubRelease?.order === 'npm-first' ||
    (githubRelease?.order === 'draft-first' && githubRelease.openedBy === 'workflow')
  );
}

/**
 * npm publishes from GitHub Actions, where the trusted publisher lives, so the provenance names
 * the tag. A dispatched workflow runs on the tag's own ref, and the run watched is the one the
 * dispatch created: its id is read from the dispatch, not guessed from a list. A workflow the push
 * of the tag started is found by the exact commit the tag names. A tag whose packages the registry
 * already holds is not published again — unless the workflow is also responsible for publishing or
 * activating the GitHub Release and the release is still missing or a draft, in which case this
 * stage waits for the workflow run to finish green and confirms the release is public. If the
 * workflow fails after npm already accepted every package of the tag (e.g. CDN tarball replication
 * lag), this stage continues waiting for the archives instead of aborting an already-accepted
 * publication — unless the workflow still left a workflow-published GitHub Release missing or draft.
 */
export async function npmStage(
  context: ReleaseContext,
  input: {
    repository: string;
    trigger: LibraryNpmTrigger;
    packages: readonly ResolvedLibraryPackage[];
    /** The tag's assets on the node, relative to the checkout, when the node built them. */
    directory: string | null;
    project?: string;
    progressRoot?: string;
    environment?: Readonly<Record<string, string | undefined>>;
    githubRelease?: LibraryGithubRelease;
    published?: RegistryHasVersion;
    watch?: (runId: number) => Promise<void>;
    sleep?: (milliseconds: number) => Promise<void>;
    registryFetch?: NpmRegistryFetch;
    now?: () => number;
    visibilityTimeoutMs?: number;
    visibilityPollIntervalMs?: number;
  },
): Promise<void> {
  const { tag } = context;
  const { trigger } = input;
  const fetchImpl = input.registryFetch ?? defaultRegistryFetch;
  const published = input.published ?? registryHasVersion(fetchImpl);
  const packagesLabel = namedLibraryPackages(input.packages);
  const workflowPublishesRelease = workflowPublishesGithubRelease(input.githubRelease);
  if (await allPackagesAccepted(input.packages, published)) {
    if (!workflowPublishesRelease) {
      context.say(`✓ npm: ${packagesLabel} is already in the registry`);
      return;
    }
    const release = await releaseOnGithub(context, input.repository);
    if (release !== null && !release.isDraft) {
      context.say(
        `✓ npm: ${packagesLabel} is already in the registry and GitHub Release ${tag} is public`,
      );
      return;
    }
    const state = release === null ? 'missing' : 'still a draft';
    context.say(
      `→ npm: ${packagesLabel} is already in the registry, but GitHub Release ${tag} is ${state}; waiting for ${trigger.workflow}`,
    );
    await requireGreenWorkflowRun(context, {
      repository: input.repository,
      workflow: trigger.workflow,
      voice: 'npm',
      sha: await taggedCommit(context),
      event: trigger.kind === 'tag-push' ? 'push' : 'workflow_dispatch',
      branch: tag,
      awaitListing: true,
      ...(input.project === undefined ? {} : { project: input.project }),
      ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
      ...(input.environment === undefined ? {} : { environment: input.environment }),
      ...(trigger.watchTimeoutMs === undefined
        ? {}
        : { watchTimeoutMs: trigger.watchTimeoutMs }),
      ...(input.watch === undefined ? {} : { watch: input.watch }),
      ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
      ...(input.now === undefined ? {} : { now: input.now }),
    });
    const settled = await releaseOnGithub(context, input.repository);
    if (settled === null) {
      throw new Error(
        `release-draft-missing: ${trigger.workflow} on ${tag} succeeded, but GitHub Release ${tag} is still missing`,
      );
    }
    if (settled.isDraft) {
      throw new Error(
        `release-still-draft: ${trigger.workflow} on ${tag} succeeded, but GitHub Release ${tag} is still a draft`,
      );
    }
    context.say(
      `✓ npm: ${trigger.workflow} on ${tag} settled with ${packagesLabel} in the registry and GitHub Release ${tag} public`,
    );
    return;
  }
  const runWorkflow = async (): Promise<string> => {
    if (trigger.kind === 'tag-push') {
      await requireGreenWorkflowRun(context, {
        repository: input.repository,
        workflow: trigger.workflow,
        voice: 'npm',
        sha: await taggedCommit(context),
        event: 'push',
        branch: tag,
        awaitListing: true,
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
        ...(input.environment === undefined ? {} : { environment: input.environment }),
        ...(trigger.watchTimeoutMs === undefined
          ? {}
          : { watchTimeoutMs: trigger.watchTimeoutMs }),
        ...(input.watch === undefined ? {} : { watch: input.watch }),
        ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
        ...(input.now === undefined ? {} : { now: input.now }),
      });
      return `✓ npm: ${trigger.workflow} on ${tag} published ${packagesLabel}`;
    }
    const fields = await trigger.inputs({
      root: context.root,
      tag,
      directory:
        input.directory === null ? null : path.join(context.root, input.directory),
    });
    const runId = parseWorkflowRunId(
      await releaseAnswer(context, [
        'gh',
        'workflow',
        'run',
        trigger.workflow,
        '--repo',
        input.repository,
        '--ref',
        tag,
        ...Object.entries(fields).flatMap(([key, value]) => [
          '--field',
          `${key}=${value}`,
        ]),
      ]),
    );
    context.say(`→ npm: ${trigger.workflow} run ${runId} on ${tag}`);
    await (
      input.watch ??
      ((id) =>
        watchWorkflowRun({
          runId: id,
          cwd: context.root,
          repository: input.repository,
          workflow: trigger.workflow,
          stage: 'npm',
          ...(input.project === undefined ? {} : { project: input.project }),
          ...(input.progressRoot === undefined
            ? {}
            : { progressRoot: input.progressRoot }),
          ...(input.environment === undefined ? {} : { environment: input.environment }),
          report: context.say,
          ...(trigger.watchTimeoutMs === undefined
            ? {}
            : { timeoutMs: trigger.watchTimeoutMs }),
          ...(input.now === undefined ? {} : { now: input.now }),
          ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
          execute: async (spec) =>
            await context.commands.capture(
              [spec.command, ...spec.args],
              spec.timeoutMs === undefined ? undefined : { timeoutMs: spec.timeoutMs },
            ),
        }))
    )(runId);
    return `✓ npm: ${trigger.workflow} run ${runId} published ${packagesLabel}`;
  };

  try {
    context.say(await runWorkflow());
  } catch (workflowError) {
    // tolerates: if checking post-failure registry acceptance fails, rethrow the workflow failure.
    const accepted = await allPackagesAccepted(input.packages, published).catch(
      () => false,
    );
    if (!accepted) throw workflowError;
    if (workflowPublishesRelease) {
      // tolerates: if checking post-failure GitHub Release state fails, rethrow the workflow failure.
      const release = await releaseOnGithub(context, input.repository).catch(() => null);
      if (release === null || release.isDraft) throw workflowError;
    }
    context.say(
      `→ npm: ${trigger.workflow} failed after npm accepted ${packagesLabel}; waiting for the registry archive to be served`,
    );
    await waitForAcceptedRegistryArchives({
      packages: input.packages,
      fetchImpl,
      sleep: input.sleep ?? ((ms) => Bun.sleep(ms)),
      now: input.now ?? (() => Date.now()),
      timeoutMs: input.visibilityTimeoutMs ?? NPM_VISIBILITY_TIMEOUT_MS,
      pollIntervalMs:
        input.visibilityPollIntervalMs ?? DEFAULT_NPM_VISIBILITY_POLL_INTERVAL_MS,
      workflowError,
      ...(input.project === undefined ? {} : { project: input.project }),
      cwd: context.root,
      ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
      ...(input.environment === undefined ? {} : { environment: input.environment }),
    });
    context.say(
      `✓ npm: ${packagesLabel} was accepted by npm and its archive is now served`,
    );
  }
}
