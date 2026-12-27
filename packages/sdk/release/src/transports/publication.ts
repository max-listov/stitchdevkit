import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import type { DeployMode } from './schemas.ts';
import { SNAPSHOT_REF_PREFIX } from './snapshot-tree.ts';

export const PublicationEvidenceSchema = z.object({
  /** `no-remote`: the repository names no origin, so its source is kept by the node alone. */
  status: z.enum(['published', 'deferred', 'no-remote']),
  targetRef: z.string().min(1),
  publishDeferred: z.boolean(),
  failure: z.string().nullable(),
});
type PublicationEvidence = z.infer<typeof PublicationEvidenceSchema>;

const DeferredPublicationSchema = z.object({
  schemaVersion: z.literal(1),
  sha: GitShaSchema,
  targetRef: z.string().min(1),
  createdAt: UtcInstantSchema,
});
type DeferredPublication = z.infer<typeof DeferredPublicationSchema>;

function intentRoot(config: ReleaseDeployConfig): string {
  return path.join(
    releaseRuntimeRoot(config.project),
    'state',
    'runtime',
    'publish-intents',
  );
}

function intentPath(config: ReleaseDeployConfig, intent: DeferredPublication): string {
  return path.join(intentRoot(config), `${intent.sha}.json`);
}

async function writeIntent(
  config: ReleaseDeployConfig,
  intent: DeferredPublication,
): Promise<void> {
  const root = intentRoot(config);
  await mkdir(root, { recursive: true });
  const target = intentPath(config, intent);
  await writeFileAtomic(target, `${JSON.stringify(intent, null, 2)}\n`, { mode: 0o644 });
}

async function remoteRefSha(root: string, targetRef: string): Promise<string | null> {
  const output = (
    await runStageCommand({
      command: 'git',
      args: ['ls-remote', 'origin', targetRef],
      cwd: root,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  const [remoteSha, remoteRef, extra] = output.trim().split(/\s+/);
  if (!remoteSha) return null;
  if (remoteRef !== targetRef || extra)
    throw new Error(`origin answers ${output.trim()} for ${targetRef}`);
  return GitShaSchema.parse(remoteSha);
}

export function dispatchedWorkflowRunId(): string {
  const id = Bun.env.GITHUB_RUN_ID;
  if (!id)
    throw new Error(
      'A dispatched deploy runs only inside the GitHub Actions run that owns it: GITHUB_RUN_ID is missing',
    );
  return id;
}

/** A hosted run observes its prepared branch through the same path for a deployment and a no-op. */
export async function publishDeploySource(input: {
  config: ReleaseDeployConfig;
  sha: string;
  mode: DeployMode;
  snapshot: boolean;
}): Promise<PublicationEvidence> {
  if (input.mode === 'dispatched') dispatchedWorkflowRunId();
  if (input.mode === 'actions' && input.snapshot && input.config.project.productRelease)
    throw new Error('product-release-requires-committed-source');
  if (
    input.mode === 'dispatched' ||
    (input.mode === 'actions' && input.config.project.productRelease)
  ) {
    const targetRef =
      input.mode === 'dispatched' && input.snapshot
        ? `${SNAPSHOT_REF_PREFIX}/${input.sha}`
        : `refs/heads/${input.config.project.branch}`;
    const remoteSha = await remoteRefSha(input.config.projectRoot, targetRef);
    if (remoteSha !== input.sha)
      throw new Error(
        `Hosted release expects published ${input.sha}, origin is ${remoteSha ?? 'missing'}. Run deploy --direct to release the tagged delivery, or prepare and publish a candidate at the branch head.`,
      );
    return { status: 'published', targetRef, publishDeferred: false, failure: null };
  }
  return publishExactGitSha(input.config, input.sha, {
    snapshot: input.snapshot,
    mode: input.mode,
  });
}

/**
 * A branch on origin that already holds the release as an ancestor has published it.
 *
 * A published version stays the release of every later commit that delivers nothing new — a
 * task file, a document — so the release sha can be behind the branch. Pushing it as the head
 * would move the branch back, which origin refuses as non-fast-forward; the commit is already
 * there, and that is all a release asks of origin.
 */
async function branchHolds(
  root: string,
  sha: string,
  remoteSha: string,
): Promise<boolean> {
  const outcome = await runStageCommand({
    command: 'git',
    args: ['merge-base', '--is-ancestor', sha, remoteSha],
    cwd: root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  return outcome.exitCode === 0;
}

/** Whether the repository names an origin at all; one that does not answer is still named. */
async function hasOrigin(root: string): Promise<boolean> {
  const remotes = await runStageCommand({
    command: 'git',
    args: ['remote'],
    cwd: root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  return remotes.stdout.split('\n').includes('origin');
}

async function pushAndVerify(input: {
  root: string;
  sha: string;
  targetRef: string;
}): Promise<void> {
  if (input.targetRef.startsWith('refs/heads/')) {
    const remoteSha = await remoteRefSha(input.root, input.targetRef);
    if (remoteSha === input.sha) return;
    if (remoteSha && (await branchHolds(input.root, input.sha, remoteSha))) return;
  }
  await runStageCommand({
    command: 'git',
    args: ['push', 'origin', `${input.sha}:${input.targetRef}`],
    cwd: input.root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  const remoteSha = await remoteRefSha(input.root, input.targetRef);
  if (remoteSha !== input.sha) {
    throw new Error(`origin is ${remoteSha ?? 'missing'}, expected ${input.sha}`);
  }
}

async function objectRoot(config: ReleaseDeployConfig, sha: string): Promise<string> {
  for (const root of [config.project.repositoryRoot, config.projectRoot]) {
    if (!(await hasOrigin(root))) continue;
    const probe = await runStageCommand({
      command: 'git',
      args: ['cat-file', '-e', `${sha}^{commit}`],
      cwd: root,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (probe.exitCode === 0) return root;
  }
  throw new Error(`Deferred publication object is unavailable: ${sha}`);
}

/** Flush durable local publication debt before naming another local release. */
export async function reconcileDeferredPublications(
  config: ReleaseDeployConfig,
): Promise<number> {
  const root = intentRoot(config);
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
  let published = 0;
  for (const entry of entries.filter((name) => name.endsWith('.json')).sort()) {
    const file = path.join(root, entry);
    const intent = DeferredPublicationSchema.parse(await Bun.file(file).json());
    await pushAndVerify({
      root: await objectRoot(config, intent.sha),
      sha: intent.sha,
      targetRef: intent.targetRef,
    });
    await rm(file);
    published += 1;
  }
  return published;
}

/**
 * Publish the exact source identity. An origin that is named has to answer, and only an explicit local
 * release may defer it. A repository that names none has nowhere to publish: its source travels to the
 * node with the release and the node keeps it. A hosted run is the exception, it reads the source from
 * origin.
 */
export async function publishExactGitSha(
  config: ReleaseDeployConfig,
  sha: string,
  options: { snapshot: boolean; mode: Exclude<DeployMode, 'dispatched'> },
): Promise<PublicationEvidence> {
  const local = options.mode === 'local';
  const nowhere = options.mode !== 'actions' && !(await hasOrigin(config.projectRoot));
  if (local && !nowhere) await reconcileDeferredPublications(config);
  const targetRef = options.snapshot
    ? `${SNAPSHOT_REF_PREFIX}/${sha}`
    : `refs/heads/${config.project.branch}`;
  if (nowhere)
    return { status: 'no-remote', targetRef, publishDeferred: false, failure: null };
  try {
    await pushAndVerify({ root: config.projectRoot, sha, targetRef });
    return {
      status: 'published',
      targetRef,
      publishDeferred: false,
      failure: null,
    };
  } catch (error) {
    if (!local) throw error;
    const failure = error instanceof Error ? error.message : String(error);
    await writeIntent(config, {
      schemaVersion: 1,
      sha,
      targetRef,
      createdAt: new Date().toISOString(),
    });
    return {
      status: 'deferred',
      targetRef,
      publishDeferred: true,
      failure,
    };
  }
}
