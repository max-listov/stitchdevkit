import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BatchWithList } from '../../../quality/src/check-list-batch.ts';
import type { Actor } from '../../../src/actor.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import type { ReleaseAttemptNumber } from '../../../src/release-observability.ts';
import { releaseRunEnvironment } from '../../../src/run-record.ts';
import { resolveActorAsync } from '../actor/resolve.ts';
import type { NpmRegistryFetch } from '../npm/contracts.ts';
import type { verifyTrustedNpmPackages } from '../npm/verify.ts';
import type { publishProductVersion } from '../product/product-version-git.ts';
import { resolveNextPublicationAttemptNumber } from '../publication/attempt-number.ts';
import {
  type ConductedOutcome,
  type ConductedPublication,
  type ConductedStage,
  commandPublicationJournal,
  conductPublication,
  type PublicationConductorJournal,
} from '../publication/conductor.ts';
import { defaultPublicationRoot } from '../publication/observe-cli.ts';
import { assertPublicationProjectMatchesRepository } from '../publication/project-id-guard.ts';
import type { ReleaseContent } from '../release/content-contract.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import { collectAutoReleaseIntent } from '../release/work-items-collect.ts';
import {
  checkoutGit,
  prepareCandidate,
  type ReleaseGit,
  requireHeadAtReleaseTags,
} from './candidate.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';
import {
  type LibraryReleaseDeclaration,
  libraryDeclarationRefusal,
  npmArchiveName,
  type ResolvedLibraryTag,
} from './contract.ts';
import type { RegistryHasVersion } from './npm-registry-wait.ts';
import {
  nodeReceiptStage,
  workflowRunSettleStage,
  workflowRunStartStage,
} from './proofs.ts';
import { previousReleaseSha, resolveLibraryReleaseContent } from './release-content.ts';
import { runTagStage } from './release-tag-stage.ts';
import { isPostPushStage, libraryReleaseStages, libraryStagePlan } from './stage-plan.ts';
import { candidateStage, commitStage, pushStage, tagStage } from './tree-stages.ts';

const ManifestSchema = z.looseObject({ version: z.string().min(1) });

function commandsGit(context: ReleaseContext): ReleaseGit {
  return async (args) => await releaseAnswer(context, ['git', ...args]);
}

/** The tags of a release with the versions and archives of their packages. */
export async function resolveLibraryTags(
  declaration: LibraryReleaseDeclaration,
  input: { root: string; version: string },
): Promise<ResolvedLibraryTag[]> {
  const resolved: ResolvedLibraryTag[] = [];
  for (const tag of declaration.tags) {
    const packages = [];
    for (const item of tag.packages) {
      let version = input.version;
      if (item.manifest !== undefined) {
        const file = path.join(input.root, item.manifest);
        const parsed = ManifestSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
        if (!parsed.success)
          throw new Error(`library-manifest-invalid: ${item.manifest} names no version`);
        version = parsed.data.version;
      }
      packages.push({
        name: item.name,
        version,
        archive: (item.archive ?? ((v: string) => npmArchiveName(item.name, v)))(version),
        ...(item.source === undefined ? {} : { source: item.source }),
      });
    }
    const [lead] = packages;
    if (lead === undefined)
      throw new Error(
        `library-package-missing: the tag ${tag.prefix}<version> publishes no package`,
      );
    const name = `${tag.prefix}${lead.version}`;
    if (resolved.some((earlier) => earlier.name === name))
      throw new Error(`library-tag-repeated: two tags are named ${name}`);
    resolved.push({
      name,
      version: lead.version,
      packages,
      latest: tag.latest,
    });
  }
  return resolved;
}

/** What the common list of an open batch of this repository still owes, read only when a tag is made. */
async function batchRefusal(
  context: ReleaseContext,
  { batches, progressRoot }: LibraryStageSeams,
): Promise<string | null> {
  // load-on-demand: the readers of tasks are needed by the tag stage alone, not by every release command.
  const { commonListRefusal } = await loadOnDemand(
    () => import('../../../quality/src/check-list-batch.ts'),
  );
  return await commonListRefusal(context.root, {
    ...(batches === undefined ? {} : { batches }),
    ...(progressRoot === undefined ? {} : { progressRoot }),
    say: context.say,
  });
}

/** What a stage takes from the world beside the declaration: the seams its tests replace. */
export interface LibraryStageSeams {
  /** The message of the release commit, for the candidate of an uncommitted tree. */
  messageFile?: string;
  /** The prepared candidate SHA this release run is pinned to across tree stages. */
  candidateSha?: string;
  git?: ReleaseGit;
  watch?: (runId: number) => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  retryPollMs?: number;
  verifyOrigin?: (input: { root: string; repository: string }) => Promise<void>;
  publish?: typeof publishProductVersion;
  published?: RegistryHasVersion;
  registryFetch?: NpmRegistryFetch;
  now?: () => number;
  npmVisibilityTimeoutMs?: number;
  npmVisibilityPollIntervalMs?: number;
  verifyNpm?: typeof verifyTrustedNpmPackages;
  /** Explicit run-progress root for isolated tests observing `kind: 'wait'` records. */
  progressRoot?: string;
  /** The open batches of the node; those of this machine by default. */
  batches?: readonly BatchWithList[];
  /** Environment used to resolve progress store and actor. */
  environment?: Readonly<Record<string, string | undefined>>;
}

/**
 * Run one stage of a library release in this process: the stage's process runs this, with the
 * context of its checkout. A stage that acts on a tag runs once for every tag of the release.
 */
export async function runLibraryStage(
  declaration: LibraryReleaseDeclaration,
  context: ReleaseContext,
  stage: string,
  seams?: LibraryStageSeams,
): Promise<void> {
  const resolvedSeams: LibraryStageSeams = seams ?? {};
  const refusal = libraryDeclarationRefusal(declaration);
  if (refusal) throw new Error(refusal);
  const planned = libraryStagePlan(declaration).find((entry) => entry.name === stage);
  if (planned === undefined)
    throw new Error(`library-stage-unknown: ${stage} is not a stage of this release`);
  const { repository } = declaration.forge;
  const { assets } = declaration;
  const branchPrefix = declaration.candidate?.branchPrefix;
  const expectedSha =
    resolvedSeams.candidateSha === undefined
      ? {}
      : { expectedSha: resolvedSeams.candidateSha };
  const git = resolvedSeams.git === undefined ? {} : { git: resolvedSeams.git };
  const watch = resolvedSeams.watch === undefined ? {} : { watch: resolvedSeams.watch };
  if (planned.kind === 'candidate')
    return await candidateStage(context, {
      repository,
      messageFile: resolvedSeams.messageFile,
      ...expectedSha,
      ...git,
      ...(branchPrefix === undefined ? {} : { branchPrefix: branchPrefix }),
      ...(declaration.pushTimeoutMs === undefined
        ? {}
        : { pushTimeoutMs: declaration.pushTimeoutMs }),
      tags: async () =>
        (await resolveLibraryTags(declaration, context)).map((tag) => tag.name),
      ...(resolvedSeams.verifyOrigin === undefined
        ? {}
        : { verifyOrigin: resolvedSeams.verifyOrigin }),
    });
  if (planned.kind === 'workflow-start')
    return await workflowRunStartStage(context, {
      repository,
      proof: planned.proof,
      ...expectedSha,
      ...(branchPrefix === undefined ? {} : { branchPrefix: branchPrefix }),
      ...git,
    });
  if (planned.kind === 'node-receipt')
    return await nodeReceiptStage(context, planned.proof);
  if (planned.kind === 'workflow-settle')
    return await workflowRunSettleStage(context, {
      repository,
      proof: planned.proof,
      project: declaration.journal.projectId,
      ...(resolvedSeams.progressRoot === undefined
        ? {}
        : { progressRoot: resolvedSeams.progressRoot }),
      ...(resolvedSeams.environment === undefined
        ? {}
        : { environment: resolvedSeams.environment }),
      ...expectedSha,
      ...(branchPrefix === undefined ? {} : { branchPrefix }),
      ...git,
      ...watch,
      ...(resolvedSeams.sleep === undefined ? {} : { sleep: resolvedSeams.sleep }),
      ...(resolvedSeams.retryPollMs === undefined
        ? {}
        : { retryPollMs: resolvedSeams.retryPollMs }),
      ...(resolvedSeams.now === undefined ? {} : { now: resolvedSeams.now }),
    });
  if (planned.kind === 'commit')
    return await commitStage(context, {
      proofs: declaration.proofs,
      ...expectedSha,
      ...git,
    });
  const tags = await resolveLibraryTags(declaration, context);
  const [lead, ...rest] = tags.map((tag) => tag.name);
  if (lead === undefined) throw new Error('library-tag-missing: the release has no tag');
  if (planned.kind === 'tag') {
    const { tagRefusal } = declaration;
    return await tagStage(context, {
      repository,
      tags: tags.map((tag) => ({ name: tag.name, message: declaration.tagMessage(tag) })),
      proofs: declaration.proofs,
      project: declaration.journal.projectId,
      ...(resolvedSeams.progressRoot === undefined
        ? {}
        : { progressRoot: resolvedSeams.progressRoot }),
      ...(resolvedSeams.environment === undefined
        ? {}
        : { environment: resolvedSeams.environment }),
      ...expectedSha,
      ...(branchPrefix === undefined ? {} : { branchPrefix }),
      ...watch,
      ...(resolvedSeams.sleep === undefined ? {} : { sleep: resolvedSeams.sleep }),
      ...(resolvedSeams.retryPollMs === undefined
        ? {}
        : { retryPollMs: resolvedSeams.retryPollMs }),
      ...(resolvedSeams.now === undefined ? {} : { now: resolvedSeams.now }),
      refusal: async () =>
        (await tagRefusal?.({ root: context.root, version: context.version })) ??
        (await batchRefusal(context, resolvedSeams)),
    });
  }
  if (planned.kind === 'push')
    return await pushStage(context, {
      repository,
      tags: [lead, ...rest],
      ...expectedSha,
      ...(branchPrefix === undefined ? {} : { branchPrefix: branchPrefix }),
      ...(declaration.pushTimeoutMs === undefined
        ? {}
        : { pushTimeoutMs: declaration.pushTimeoutMs }),
      ...(resolvedSeams.verifyOrigin === undefined
        ? {}
        : { verifyOrigin: resolvedSeams.verifyOrigin }),
      ...(resolvedSeams.publish === undefined ? {} : { publish: resolvedSeams.publish }),
    });
  await requireHeadAtReleaseTags(
    resolvedSeams.git ?? commandsGit(context),
    [lead, ...rest],
    resolvedSeams.candidateSha,
  );
  if (planned.kind === 'after')
    return 'run' in planned.stage
      ? await planned.stage.run(context, { repository })
      : undefined;
  if (planned.kind === 'assets') {
    if (assets.builtOn !== 'node') throw new Error('library-assets-not-built-here');
    return await assets.build(context, { repository, signer: assets.signer });
  }
  for (const tag of tags)
    await runTagStage(
      declaration,
      { ...context, tag: tag.name },
      planned.kind,
      tag,
      resolvedSeams,
    );
}

/**
 * A whole library release as one command: the candidate of the tree is prepared, and every stage
 * runs as its own process, in order, through the publication conductor, which writes each
 * transition to the node's publication journal under the library's identity. One journal record
 * stands for the run, named by its first tag; the other tags and packages travel in the stages.
 */
export async function runLibraryRelease(
  declaration: LibraryReleaseDeclaration,
  input: {
    root: string;
    version: string;
    messageFile?: string;
    releaseContent?: ReleaseContent;
    releaseIntent?: ReleaseIntentDeclaration;
    actor?: Actor | string;
    attemptNumber?: ReleaseAttemptNumber;
    /** Override publication journal root used to compute `attemptNumber` when omitted. */
    publicationRoot?: string;
    git?: ReleaseGit;
    journal?: PublicationConductorJournal;
    /** `environment` is for the command beside its own: it ties the runs of the stage to this release. */
    run: (
      command: readonly [string, ...string[]],
      environment: Readonly<Record<string, string>>,
    ) => Promise<number>;
    report?: (line: string) => void;
  },
): Promise<ConductedOutcome | { refusal: string }> {
  const refusal = libraryDeclarationRefusal(declaration);
  if (refusal) return { refusal };
  const git = input.git ?? checkoutGit(input.root);
  let sha: string;
  let tags: ResolvedLibraryTag[];
  let releaseContent: ReleaseContent;
  let actor: Actor;
  try {
    actor = await resolveActorAsync(
      input.actor === undefined ? undefined : { explicit: input.actor },
    );
    tags = await resolveLibraryTags(declaration, input);
    sha = (await prepareCandidate(git, input.messageFile)).sha;
    releaseContent = await resolveLibraryReleaseContent({
      root: input.root,
      sha,
      version: input.version,
      tagNames: tags.map((entry) => entry.name),
      repositoryId: declaration.forge.repository,
      ...(input.releaseContent === undefined ? {} : { explicit: input.releaseContent }),
    });
    await assertPublicationProjectMatchesRepository({
      repositoryRoot: input.root,
      projectId: declaration.journal.projectId,
      sha,
      repositoryId: declaration.forge.repository,
      releaseContent,
    });
  } catch (error) {
    return { refusal: error instanceof Error ? error.message : String(error) };
  }
  let releaseIntent = input.releaseIntent;
  if (releaseIntent === undefined && input.git === undefined) {
    try {
      const prefix = declaration.tags[0]?.prefix ?? 'v';
      const previousSha = await previousReleaseSha(git, sha, prefix);
      releaseIntent = await collectAutoReleaseIntent({
        repositoryRoot: input.root,
        sha,
        previousSha,
        projectId: declaration.journal.projectId,
        ...(input.report === undefined ? {} : { report: input.report }),
      });
    } catch {
      // tolerates: fail-open automatic work-item collection never stops a library publication
      releaseIntent = undefined;
    }
  }
  const publicationId = randomUUID();
  const attemptNumber =
    input.attemptNumber ??
    (input.publicationRoot !== undefined
      ? await resolveNextPublicationAttemptNumber({
          root: input.publicationRoot,
          identity: declaration.journal,
          currentInvocationId: publicationId,
        })
      : input.journal === undefined
        ? await resolveNextPublicationAttemptNumber({
            root: defaultPublicationRoot(),
            identity: declaration.journal,
            currentInvocationId: publicationId,
          })
        : undefined);
  const tag = tags[0]?.name;
  const tagNames = tags.map((entry) => entry.name);
  const report = input.report ?? ((line: string) => console.log(`→ release: ${line}`));
  const plan = libraryStagePlan(declaration);
  const stages = libraryReleaseStages(declaration, {
    version: input.version,
    candidateSha: sha,
    ...(input.messageFile === undefined ? {} : { messageFile: input.messageFile }),
  });
  const publicReleaseStageKind =
    declaration.githubRelease.order === 'draft-first' &&
    declaration.githubRelease.openedBy === 'stage'
      ? 'publish-release'
      : 'npm';
  const publicReleaseUrl =
    tag === undefined
      ? null
      : `https://github.com/${declaration.forge.repository}/releases/tag/${encodeURIComponent(tag)}`;
  const publication: ConductedPublication = {
    cwd: path.resolve(input.root),
    repositoryId: declaration.forge.repository,
    identity: declaration.journal,
    id: publicationId,
    version: input.version,
    sha,
    tag: tag ?? null,
    stages: stages.map((stage) => stage.name),
    publishStage: publicReleaseStageKind,
    releaseContent,
    actor,
    ...(attemptNumber === undefined ? {} : { attemptNumber }),
    ciUrl: null,
    releaseUrl: null,
    ...(releaseIntent === undefined ? {} : { releaseIntent }),
  };
  const conducted: ConductedStage[] = stages.map((stage, index) => {
    const planned = plan[index];
    const postPush = planned !== undefined && isPostPushStage(planned);
    const publishesRelease = planned?.kind === publicReleaseStageKind;
    return {
      name: stage.name,
      run: async () => {
        if (postPush) await requireHeadAtReleaseTags(git, tagNames, sha);
        const exitCode = await input.run(
          stage.command,
          releaseRunEnvironment(publicationId),
        );
        if (exitCode === 0) {
          if (publishesRelease && publicReleaseUrl !== null) {
            publication.releaseUrl = publicReleaseUrl;
          }
          return;
        }
        if (stage.optional) {
          report(`${stage.name} exited ${exitCode}; the release stands without it`);
          return;
        }
        throw new Error(`${stage.command.join(' ')} exited ${exitCode}`);
      },
    };
  });
  return await conductPublication({
    publication,
    stages: conducted,
    journal: input.journal ?? commandPublicationJournal(),
    report,
  });
}
