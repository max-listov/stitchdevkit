import { stat } from 'node:fs/promises';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../command.ts';
import type { ReleaseSourceInput } from '../options-schema.ts';
import { bundledRef, productSourceBundleRefspecs } from './product-source-bundle.ts';

export async function assertRequestedCommit(options: ReleaseSourceInput): Promise<void> {
  const commit = await runStageCommand({
    command: 'git',
    args: ['cat-file', '-e', `${options.sha}^{commit}`],
    cwd: options.project.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (commit.exitCode !== 0) {
    throw new Error(`Requested release commit is unavailable: ${options.sha}`);
  }
  if (options.snapshotBase) {
    /*
     * A snapshot is never on the branch. Its identity is the snapshot ref
     * naming exactly this commit, and its provenance is a first parent that
     * is the declared base sitting on the branch.
     */
    const snapshotRef = await runStageCommand({
      command: 'git',
      args: ['rev-parse', `refs/devkit/snapshots/${options.sha}`],
      cwd: options.project.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (snapshotRef.exitCode !== 0 || snapshotRef.stdout.trim() !== options.sha) {
      throw new Error(`Snapshot ref does not name the release: ${options.sha}`);
    }
    if (!options.snapshotParent) {
      throw new Error('Snapshot parent provenance is missing');
    }
    const parentLine = (
      await runStageCommand({
        command: 'git',
        args: ['rev-list', '--parents', '-n', '1', options.sha],
        cwd: options.project.repositoryRoot,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout;
    const [commitSha, ...parents] = parentLine.split(' ');
    if (commitSha !== options.sha || parents[0] !== options.snapshotParent) {
      throw new Error(
        `Snapshot first parent ${parents[0] ?? 'missing'} does not match declared parent ${options.snapshotParent}`,
      );
    }
    const baseAncestry = await runStageCommand({
      command: 'git',
      args: [
        'merge-base',
        '--is-ancestor',
        options.snapshotBase,
        `refs/heads/${options.project.branch}`,
      ],
      cwd: options.project.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (baseAncestry.exitCode !== 0) {
      throw new Error(
        `Snapshot base is not on ${options.project.branch}: ${options.snapshotBase}`,
      );
    }
    const parentOnBranch = await runStageCommand({
      command: 'git',
      args: [
        'merge-base',
        '--is-ancestor',
        options.snapshotParent,
        `refs/heads/${options.project.branch}`,
      ],
      cwd: options.project.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    const parentSnapshotRef = await runStageCommand({
      command: 'git',
      args: ['rev-parse', '--verify', `refs/devkit/snapshots/${options.snapshotParent}`],
      cwd: options.project.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (
      parentOnBranch.exitCode !== 0 &&
      (parentSnapshotRef.exitCode !== 0 ||
        parentSnapshotRef.stdout !== options.snapshotParent)
    ) {
      throw new Error(
        `Snapshot parent is not trusted release history: ${options.snapshotParent}`,
      );
    }
    const baseInParent = await runStageCommand({
      command: 'git',
      args: ['merge-base', '--is-ancestor', options.snapshotBase, options.snapshotParent],
      cwd: options.project.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (baseInParent.exitCode === 0) {
      if (parents.length !== 1) {
        throw new Error('Snapshot has an unnecessary branch merge parent');
      }
    } else {
      const commonBase = await runStageCommand({
        command: 'git',
        args: ['merge-base', options.snapshotParent, options.snapshotBase],
        cwd: options.project.repositoryRoot,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (
        commonBase.exitCode !== 0 ||
        !commonBase.stdout ||
        parents.length !== 2 ||
        parents[1] !== options.snapshotBase
      ) {
        throw new Error(
          `Snapshot does not merge branch base ${options.snapshotBase} after parent ${options.snapshotParent}`,
        );
      }
    }
    return;
  }
  const ancestry = await runStageCommand({
    command: 'git',
    args: [
      'merge-base',
      '--is-ancestor',
      options.sha,
      `refs/heads/${options.project.branch}`,
    ],
    cwd: options.project.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (ancestry.exitCode !== 0) {
    throw new Error(
      `Requested release is not on ${options.project.branch}: ${options.sha}`,
    );
  }
}

/**
 * The release fetches into the trusted bare repository the project declares on this node, which
 * the operator creates once before the first release. Without it every git step starts in a
 * directory that does not exist, which the operating system reports as the tool being missing.
 */
export async function assertReleaseRepository(repositoryRoot: string): Promise<void> {
  const entry = await orNullWhenAbsent(() => stat(repositoryRoot));
  if (!entry?.isDirectory())
    throw new Error(
      `release-repository-missing: ${repositoryRoot} does not exist on this node; a release fetches its source into the project's trusted bare repository there — run \`first-host --prepare\` (or git init --bare ${repositoryRoot}) once and release again`,
    );
}

export async function fetchReleaseSource(options: ReleaseSourceInput): Promise<void> {
  await assertReleaseRepository(options.project.repositoryRoot);
  /*
   * A snapshot release ships two refs: the branch at its declared base, and
   * the snapshot ref naming the release itself. The branch head the bundle
   * must contain is therefore the base, not the release sha.
   */
  const expectedBranchHead = options.snapshotBase ?? options.sha;
  const snapshotRefspec = options.snapshotBase
    ? `refs/devkit/snapshots/${options.sha}:refs/devkit/snapshots/${options.sha}`
    : null;
  if (options.sourceBundle) {
    await runStageCommand({
      command: 'git',
      args: ['bundle', 'verify', options.sourceBundle],
      cwd: options.project.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const branchHead = await bundledRef(
      options.project.repositoryRoot,
      options.sourceBundle,
      `refs/heads/${options.project.branch}`,
    );
    if (
      !branchHead ||
      (branchHead !== expectedBranchHead &&
        (!options.project.productRelease || options.snapshotBase))
    ) {
      throw new Error(`Source bundle does not contain exact ${options.project.branch}`);
    }
    if (options.snapshotBase) {
      const bundledSnapshot = await bundledRef(
        options.project.repositoryRoot,
        options.sourceBundle,
        `refs/devkit/snapshots/${options.sha}`,
      );
      if (bundledSnapshot !== options.sha) {
        throw new Error(`Source bundle does not contain snapshot ${options.sha}`);
      }
    }
    const productRefspecs = await productSourceBundleRefspecs(options, branchHead);
    await runStageCommand({
      command: 'git',
      args: [
        'fetch',
        '--atomic',
        ...(options.project.productRelease ? ['--no-tags'] : []),
        options.sourceBundle,
        `refs/heads/${options.project.branch}:refs/heads/${options.project.branch}`,
        ...(snapshotRefspec ? [snapshotRefspec] : []),
        ...productRefspecs,
      ],
      cwd: options.project.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await assertRequestedCommit(options);
    return;
  }
  await runStageCommand({
    command: 'git',
    args: [
      'fetch',
      'origin',
      `refs/heads/${options.project.branch}:refs/heads/${options.project.branch}`,
      ...(snapshotRefspec ? [snapshotRefspec] : []),
    ],
    cwd: options.project.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await assertRequestedCommit(options);
}
