import path from 'node:path';
import { acquireRunScratch } from '../../../src/run-scratch.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { publishedDeliveryCommit } from '../product/product-version-preparation.ts';

import { hostedSnapshotSource, verifyHostedSnapshot } from './hosted-snapshot.ts';
import {
  describeReleaseTreeEntries,
  releaseTreeEntries,
  uncleanReleaseEntries,
} from './release-tree-status.ts';
import { captureTree, replaceSnapshotRef, SNAPSHOT_REF_PREFIX } from './snapshot-tree.ts';

export interface ReleaseSource {
  sha: string;
  headSha: string;
  /** The branch HEAD a dirty-tree snapshot was taken over; null for a commit. */
  snapshotBase: string | null;
  /** The first parent that continues production history; null for a commit. */
  snapshotParent: string | null;
}

interface ReleaseSourceRequest {
  dirty: boolean;
  /** The exact SHA production serves, resolved before source capture. */
  activeProductionSha: string | null;
  /** Injectable only at the command boundary; production uses `git`. */
  gitExecutable?: string;
}

export async function assertReleaseRepository(
  config: ReleaseDeployConfig,
): Promise<string> {
  const source = await resolveReleaseSource(config, {
    dirty: false,
    activeProductionSha: null,
  });
  return source.sha;
}

/**
 * Name the exact source this release will build: the branch HEAD of a clean
 * tree, or — only when the operator said `--dirty` — a synthetic snapshot
 * commit of the working tree. A dirty tree without the flag stays an error:
 * deploying half-finished work must be said out loud, never happen by accident.
 */
export async function resolveReleaseSource(
  config: ReleaseDeployConfig,
  request: ReleaseSourceRequest,
): Promise<ReleaseSource> {
  const gitExecutable = request.gitExecutable ?? 'git';
  const hosted = hostedSnapshotSource();
  const branch = (
    await runStageCommand({
      command: gitExecutable,
      args: ['branch', '--show-current'],
      cwd: config.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  if (hosted && branch) throw new Error('A hosted snapshot requires a detached checkout');
  if (!hosted && branch !== config.project.branch) {
    throw new Error(`Release branch must be ${config.project.branch}, got ${branch}`);
  }
  const unclean = uncleanReleaseEntries(
    releaseTreeEntries(
      (
        await runStageCommand({
          command: gitExecutable,
          args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
          cwd: config.projectRoot,
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          /* The first entry may begin with a space (` M`): trimming would shift its path. */
          output: {
            capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES, trim: false },
            exit: 'require-zero',
          },
        })
      ).stdout,
    ),
    [
      ...(config.componentGraph?.ignoredPaths ?? []),
      ...(config.project.impact?.ignoredPaths ?? []),
    ],
  );
  const status = describeReleaseTreeEntries(unclean);
  const head = GitShaSchema.parse(
    (
      await runStageCommand({
        command: gitExecutable,
        args: ['rev-parse', 'HEAD'],
        cwd: config.projectRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout,
  );
  if (hosted) {
    if (status || request.dirty)
      throw new Error('A hosted snapshot requires a clean detached checkout');
    await verifyHostedSnapshot(config, hosted, head);
    return {
      sha: head,
      headSha: hosted.baseSha,
      snapshotBase: hosted.baseSha,
      snapshotParent: hosted.parentSha,
    };
  }
  if (!status) {
    const unit = config.project.productRelease?.unit;
    return {
      sha: unit
        ? await publishedDeliveryCommit({
            repositoryRoot: config.projectRoot,
            unit,
            head,
          })
        : head,
      headSha: head,
      snapshotBase: null,
      snapshotParent: null,
    };
  }
  if (!request.dirty) throw new Error(`Release repository is not clean:\n${status}`);
  const parent = await resolveSnapshotParent({
    root: config.projectRoot,
    branchBase: head,
    activeProductionSha: request.activeProductionSha,
    gitExecutable,
  });
  const sha = await createWorkingTreeSnapshot(config, head, parent, gitExecutable);
  return { sha, headSha: head, snapshotBase: head, snapshotParent: parent.sha };
}

async function isAncestor(input: {
  root: string;
  ancestor: string;
  descendant: string;
  gitExecutable: string;
}): Promise<boolean> {
  const outcome = await runStageCommand({
    command: input.gitExecutable,
    args: ['merge-base', '--is-ancestor', input.ancestor, input.descendant],
    cwd: input.root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (outcome.exitCode === 0) return true;
  if (outcome.exitCode === 1) return false;
  throw new Error(
    `Failed to inspect release ancestry ${input.ancestor}..${input.descendant}: ${outcome.stderr}`,
  );
}

interface SnapshotParent {
  sha: string;
  includeBranchBase: boolean;
}

/**
 * Select a parent only from locally provable release history.
 *
 * A committed production SHA must still be on the declared branch. A snapshot
 * production SHA is trusted only through its exact DevKit ref and must share
 * history with the current branch. The active snapshot stays the first parent;
 * when the branch moved on another arm, its current HEAD becomes the second
 * parent so both production continuity and source provenance are explicit.
 */
async function resolveSnapshotParent(input: {
  root: string;
  branchBase: string;
  activeProductionSha: string | null;
  gitExecutable: string;
}): Promise<SnapshotParent> {
  if (input.activeProductionSha === null) {
    return { sha: input.branchBase, includeBranchBase: false };
  }
  const activeSha = GitShaSchema.parse(input.activeProductionSha);
  const commit = await runStageCommand({
    command: input.gitExecutable,
    args: ['cat-file', '-e', `${activeSha}^{commit}`],
    cwd: input.root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (commit.exitCode !== 0) {
    throw new Error(`Active production commit is unavailable locally: ${activeSha}`);
  }
  const activeOnBranch = await isAncestor({
    root: input.root,
    ancestor: activeSha,
    descendant: input.branchBase,
    gitExecutable: input.gitExecutable,
  });
  const snapshotRef = `${SNAPSHOT_REF_PREFIX}/${activeSha}`;
  const namedSnapshot = await runStageCommand({
    command: input.gitExecutable,
    args: ['rev-parse', '--verify', snapshotRef],
    cwd: input.root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  const activeIsTrustedSnapshot =
    namedSnapshot.exitCode === 0 && namedSnapshot.stdout === activeSha;
  if (!activeOnBranch && !activeIsTrustedSnapshot) {
    throw new Error(
      `Active production is not on ${input.branchBase.slice(0, 7)} history or named by ${snapshotRef}: ${activeSha}`,
    );
  }
  if (!activeIsTrustedSnapshot) {
    return { sha: input.branchBase, includeBranchBase: false };
  }
  const commonBase = await runStageCommand({
    command: input.gitExecutable,
    args: ['merge-base', activeSha, input.branchBase],
    cwd: input.root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (commonBase.exitCode !== 0 || !commonBase.stdout) {
    throw new Error(
      `Active production snapshot is incompatible with ${input.branchBase}: ${activeSha}`,
    );
  }
  const branchAlreadyInSnapshot = await isAncestor({
    root: input.root,
    ancestor: input.branchBase,
    descendant: activeSha,
    gitExecutable: input.gitExecutable,
  });
  return { sha: activeSha, includeBranchBase: !branchAlreadyInSnapshot };
}

/**
 * A commit object for the working tree that touches nothing the owner sees.
 *
 * The tree is captured through a temporary `GIT_INDEX_FILE`, so the real index
 * — the owner's review buffer — is never read from or written to; the branch
 * ref never moves, so history stays clean. The commit exists only under
 * `refs/devkit/snapshots/<sha>`, which keeps it from garbage collection and
 * names it for publication, transfer and rollback. Previous local snapshot
 * refs are pruned here: origin keeps the published ones as release provenance.
 */
async function createWorkingTreeSnapshot(
  config: ReleaseDeployConfig,
  branchBase: string,
  snapshotParent: SnapshotParent,
  gitExecutable: string,
): Promise<string> {
  const snapshotScratch = await acquireRunScratch({ prefix: 'devkit-snapshot' });
  const scratch = snapshotScratch.root;
  const ownerIndex = path.join(scratch, 'owner-index');
  const environment = { GIT_INDEX_FILE: ownerIndex };
  try {
    await runStageCommand({
      command: gitExecutable,
      args: ['read-tree', branchBase],
      cwd: config.projectRoot,
      env: environment,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const tree = await captureTree(config.projectRoot, environment, gitExecutable);
    const sha = GitShaSchema.parse(
      (
        await runStageCommand({
          command: gitExecutable,
          args: [
            'commit-tree',
            tree,
            '-p',
            snapshotParent.sha,
            ...(snapshotParent.includeBranchBase ? ['-p', branchBase] : []),
            '-m',
            `devkit snapshot of ${config.project.branch}@${branchBase.slice(0, 7)} on ${snapshotParent.sha.slice(0, 7)}`,
          ],
          cwd: config.projectRoot,
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
        })
      ).stdout,
    );
    /*
     * A snapshot ref is deletable only once nothing released still deployments on
     * it. Keeping just the immediate parent looked equivalent — a chain is
     * linear — but the third workspace revision in a row deleted the first one's ref while
     * its commit was still reachable from what production runs, and forwardness
     * then read that commit as abandoned history: production could be entered
     * and never left except by the merge this whole path exists to avoid.
     */
    const reachable = new Set(
      (
        await runStageCommand({
          command: gitExecutable,
          args: ['rev-list', sha],
          cwd: config.projectRoot,
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
        })
      ).stdout
        .split('\n')
        .filter(Boolean),
    );
    const staleRefs = (
      await runStageCommand({
        command: gitExecutable,
        args: ['for-each-ref', '--format=%(refname)', SNAPSHOT_REF_PREFIX],
        cwd: config.projectRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout;
    await replaceSnapshotRef({
      root: config.projectRoot,
      sha,
      staleRefs: staleRefs
        .split('\n')
        .filter(Boolean)
        .filter((ref) => !reachable.has(ref.slice(SNAPSHOT_REF_PREFIX.length + 1))),
      gitExecutable,
    });
    return sha;
  } finally {
    /*
     * Said out loud with the path, because a scratch that will not go is a
     * thing somebody has to go and look at — and reported rather than thrown,
     * so it cannot replace the failure that brought the run here.
     */
    await snapshotScratch.release().catch((error: unknown) => {
      console.error(`Snapshot scratch cleanup failed: ${String(error)}`);
    });
  }
}

/**
 * Read the SHA production currently serves, or `null` when production is empty.
 *
 * `sshExecutable` names the client binary; it is a parameter so the transport
 * can be exercised against a deployment-in that reproduces OpenSSH argument delivery.
 */
