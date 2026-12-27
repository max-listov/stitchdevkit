import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { parseJsonOrNull } from '../../../../../src/json-text.ts';
import { Sha256HexSchema } from '../../../../../src/wire-primitives.ts';
import {
  SystemdServiceUnitSchema,
  SystemdTimerUnitSchema,
} from '../../../contract/runtime-manifest.ts';
import type { RetentionArtifact } from '../../../release/capacity-retention-contract.ts';
import { standbySystemdUnit } from '../../../supervisor/systemd-standby-names.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../../command.ts';
import { porcelainLine, readReleaseStatusAnswer } from '../../git-porcelain.ts';
import {
  createEngineOwnedReleasePaths,
  isEngineOwnedReleaseStatusLine,
  RUNTIME_MANIFEST_RELATIVE_PATH,
} from '../../owned-release-paths.ts';
import {
  type PreparedIgnored,
  preparedIgnoredCovers,
  readPreparedIgnoredInventory,
} from '../../prepared-ignored.ts';
import { wireKitDescriptorPaths } from '../../wire-kit-descriptors.ts';
import type { GitWorktreeEntry } from '../../worktree-inventory.ts';
import { quarantineTarget, restoreQuarantined } from './quarantine.ts';
import type { CleanupRun, ReleaseRoot } from './run.ts';

/**
 * Whether a registered worktree may be removed, and what it tolerated if so: rewritten tracked
 * files (`drift`) and ignored entries nobody could judge (`unjudgedIgnored`).
 */
type WorktreeVerdict =
  | { safe: true; drift: string[]; unjudgedIgnored: number }
  | { safe: false; reason: string };

const IGNORED = '!! ';

/**
 * The decision to remove a registered worktree, from what Git and the registry said about it.
 *
 * `statusLines` are the records of `git status --porcelain -z --untracked-files=all
 * --ignored=matching` as lines (`porcelainLine`), so no path is quoted; lines of files the engine
 * itself writes are not drift. Locked, unreadable and drifted worktrees are refused, because
 * dirty content may be somebody's only copy of an edit made on the node. One exception: a
 * rewritten tracked file in a release no rollback can reach (`unreachableBy`) is not a lone
 * copy, since nothing will run it again and the bytes it replaced are in Git — an identity
 * cutover rewrote the old name inside every earlier release root, so each of them read as
 * hand-edited and was refused forever. Untracked content still refuses: that is where a lone
 * copy lives.
 *
 * Ignored content is judged against what the preparation left (`preparedIgnored`): an entry it
 * recorded is the engine's to recreate, one it did not was written after the release was
 * prepared and refuses like untracked content — an application that writes its state into an
 * ignored directory of the release root (`logs/alerts-state.json`) keeps the only copy there.
 * A release prepared before the engine recorded it cannot be judged that way; its ignored
 * entries are tolerated and counted, the judgement this version had before, and such releases
 * leave with the retention window. An inventory that is there and cannot be read refuses.
 */
export function judgeRegisteredWorktree(input: {
  locked: boolean;
  statusExitCode: number | null;
  statusLines: readonly string[];
  engineOwnedPaths: ReadonlySet<string>;
  preparedIgnored: PreparedIgnored;
  unreachableBy: string | undefined;
}): WorktreeVerdict {
  const unowned = input.statusLines
    .filter((line) => !isEngineOwnedReleaseStatusLine(line, input.engineOwnedPaths))
    .filter(Boolean);
  const ignored = unowned.filter((line) => line.startsWith(IGNORED));
  const { preparedIgnored } = input;
  const tolerated = (line: string) =>
    line.startsWith(IGNORED) &&
    (preparedIgnored.kind === 'absent' ||
      (preparedIgnored.kind === 'recorded' &&
        preparedIgnoredCovers(preparedIgnored.entries, line.slice(IGNORED.length))));
  const drift = unowned.filter((line) => !tolerated(line));
  const rewrittenOnly =
    input.unreachableBy !== undefined &&
    drift.every((line) => !line.startsWith('??') && !line.startsWith('!!'));
  if (input.locked) return { safe: false, reason: 'registered worktree is locked' };
  if (input.statusExitCode !== 0)
    return { safe: false, reason: 'git status failed in the registered worktree' };
  if (ignored.length > 0 && preparedIgnored.kind === 'unreadable')
    return {
      safe: false,
      reason: 'the inventory of what the preparation left ignored is unreadable',
    };
  if (drift.length > 0 && !rewrittenOnly)
    return {
      safe: false,
      reason: `registered worktree contains unknown or dirty content: ${drift.slice(0, 3).join(', ')}${drift.length > 3 ? ` and ${drift.length - 3} more` : ''}`,
    };
  return {
    safe: true,
    drift,
    unjudgedIgnored: preparedIgnored.kind === 'absent' ? ignored.length : 0,
  };
}

/*
 * Only the systemd unit ownership facts of a release's `runtime-manifest/v1` are read here.
 *
 * Historical releases carry manifests sealed by earlier versions whose unrelated fields (such as a
 * prior journal namespace format, a retired target kind or an older passport shape) no longer match
 * today's strict `ProductionRuntimeManifestSchema`. Rejecting the whole manifest returned `[]`, so
 * cleanup treated the engine's own `.release/systemd/*` files as consumer drift and refused to
 * remove those releases forever. Unit and timer names still pass the exact filename schemas and
 * fragment/policy digests, so foreign paths and malformed entries stay refused.
 */
const CleanupManifestBootSchema = z.object({
  unitFragmentSha256: Sha256HexSchema,
  logLifecycle: z.object({ policySha256: Sha256HexSchema }).nullish(),
});

const CleanupManifestScheduleSchema = z.object({
  timer: SystemdTimerUnitSchema,
  unitFragmentSha256: Sha256HexSchema,
  timerFragmentSha256: Sha256HexSchema,
});

const CleanupManifestSystemdTargetSchema = z.object({
  kind: z.literal('systemd'),
  unit: SystemdServiceUnitSchema,
  operator: z
    .object({
      boot: CleanupManifestBootSchema.nullish(),
      schedule: CleanupManifestScheduleSchema.nullish(),
    })
    .nullish(),
});

const CleanupManifestEnvelopeSchema = z.object({
  schema: z.literal('runtime-manifest/v1'),
  targets: z.array(z.unknown()),
});

type CleanupManifestSystemdTarget = z.infer<typeof CleanupManifestSystemdTargetSchema>;

/** The systemd targets of a release's `runtime-manifest/v1`, or none when missing, unreadable or of another schema. */
export function readManifestTargets(
  runtimeManifest: string | null,
): CleanupManifestSystemdTarget[] {
  if (!runtimeManifest) return [];
  const envelope = CleanupManifestEnvelopeSchema.safeParse(
    parseJsonOrNull(runtimeManifest),
  );
  if (!envelope.success) return [];
  const targets: CleanupManifestSystemdTarget[] = [];
  for (const entry of envelope.data.targets) {
    const target = CleanupManifestSystemdTargetSchema.safeParse(entry);
    if (target.success) targets.push(target.data);
  }
  return targets;
}

/**
 * The untracked paths the engine writes into a release root: the units and journals its
 * manifest declares, and the project's state directories.
 *
 * The manifest is read, not required: an old release may carry one of an older shape, and a
 * removal that threw on it could never remove that release. Unreadable, it names no unit, so
 * any unit artifact counts as drift and the removal is refused rather than guessed.
 */
async function engineOwnedPathsOf(
  run: CleanupRun,
  target: string,
  statusLines: readonly string[],
): Promise<ReadonlySet<string>> {
  // tolerates: a runtime manifest that cannot be read; it names no unit, so any unit artifact counts as drift and the removal is refused.
  const runtimeManifest = await readFile(
    path.join(target, RUNTIME_MANIFEST_RELATIVE_PATH),
    'utf8',
  ).catch(() => null);
  const manifestTargets = readManifestTargets(runtimeManifest);
  const managedUnits = manifestTargets.flatMap((runtimeTarget) => {
    if (runtimeTarget.operator?.schedule)
      return [runtimeTarget.unit, runtimeTarget.operator.schedule.timer];
    return runtimeTarget.operator?.boot
      ? [runtimeTarget.unit, standbySystemdUnit(runtimeTarget.unit)]
      : [];
  });
  const managedJournalUnits = manifestTargets.flatMap((runtimeTarget) =>
    runtimeTarget.operator?.boot?.logLifecycle
      ? [runtimeTarget.unit, standbySystemdUnit(runtimeTarget.unit)]
      : [],
  );
  return createEngineOwnedReleasePaths(
    managedUnits,
    [
      ...run.options.project.stateDirectories,
      ...(await engineWrittenLinks(run, target, statusLines)),
    ],
    managedJournalUnits,
    wireKitDescriptorPaths(run.options.project, target),
  );
}

/**
 * The untracked or ignored entries that are exactly the links the engine wrote into this release
 * when it was prepared, whatever the project declares today.
 *
 * A release binds each state directory it declared at the time (`bindReleaseStateDirectories`):
 * `<release>/<dir>` becomes a symlink to the relative path of `<state root>/<dir>`. It links the
 * environment file the same way (`linkReleaseEnvironment`): `<release>/<environment link>` is a
 * symlink to the absolute path of the environment file. Judged against only the current
 * declaration, a directory the project has since stopped declaring, or a link name it has since
 * changed, left that link in every older release as unknown content, and each of those releases
 * was refused forever. The link is recognised by what the engine writes, not by name: an entry is
 * the engine's only when it is a symlink whose target is exactly that path. A file, a directory
 * or a link anywhere else under the same name is still unknown content.
 */
async function engineWrittenLinks(
  run: CleanupRun,
  target: string,
  statusLines: readonly string[],
): Promise<string[]> {
  const links: string[] = [];
  for (const line of statusLines) {
    const relative = /^(?:\?\?|!!) (.+)$/su.exec(line)?.[1];
    if (relative === undefined || relative.endsWith('/')) continue;
    const linkPath = path.join(target, relative);
    if (path.relative(target, linkPath).startsWith('..')) continue;
    // tolerates: an entry that is not a link or vanished; it stays unknown content and refuses.
    const written = await readlink(linkPath).catch(() => null);
    const placement = path.relative(
      path.dirname(linkPath),
      path.join(run.layout.stateRoot, relative),
    );
    if (written === placement || written === run.layout.environmentFile)
      links.push(relative);
  }
  return links;
}

/**
 * Removes a release checkout that Git registers as a worktree.
 *
 * Judgement first, from `git status` in the checkout; a refusal is recorded as a candidate
 * and thrown. Then the checkout is quarantined and Git's administration pruned, so the large
 * tree is drained later. If the prune fails the checkout is put back at its registered path.
 */
export async function removeRegisteredWorktree(
  run: CleanupRun,
  release: ReleaseRoot,
  target: string,
  registered: GitWorktreeEntry,
  artifact: RetentionArtifact,
): Promise<void> {
  const status = await readReleaseStatusAnswer(target, { ignored: true });
  const unreachableBy = run.unreachable.get(release.sha);
  const statusLines = status.records.map(porcelainLine);
  const verdict = judgeRegisteredWorktree({
    locked: registered.locked,
    statusExitCode: status.exitCode,
    statusLines,
    engineOwnedPaths: await engineOwnedPathsOf(run, target, statusLines),
    preparedIgnored: await readPreparedIgnoredInventory(target),
    unreachableBy,
  });
  if (!verdict.safe) {
    run.candidates.push({
      sha: release.sha,
      classification: 'registered-unsafe',
      strategy: 'none',
      outcome: 'refused',
      reason: verdict.reason,
    });
    throw new Error(
      `Registered release worktree is unsafe: ${target}: ${verdict.reason}`,
    );
  }
  let quarantined: string | null = null;
  try {
    quarantined = await quarantineTarget(run, {
      target,
      artifactId: artifact.artifactId,
      expectedIdentity: artifact.digest,
    });
    /* The checkout is now absent at its registered path. Pruning only
     * updates Git administration; the large tree is drained later. */
    await runStageCommand({
      command: 'git',
      args: ['worktree', 'prune', '--expire', 'now'],
      cwd: run.layout.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  } catch (error) {
    if (quarantined) await restoreQuarantined(run, quarantined, target);
    throw error;
  }
  run.candidates.push({
    sha: release.sha,
    classification: 'registered-clean',
    strategy: 'git-worktree-remove',
    outcome: 'removed',
    reason: removalReason(verdict, unreachableBy),
  });
}

/** What a removal tolerated, in the words of its candidate record. */
function removalReason(
  verdict: Extract<WorktreeVerdict, { safe: true }>,
  unreachableBy: string | undefined,
): string {
  const parts = [
    verdict.drift.length > 0 && unreachableBy
      ? `removed with ${verdict.drift.length} rewritten tracked file(s): no rollback can reach it (${unreachableBy})`
      : 'clean registered worktree removed through Git',
  ];
  if (verdict.unjudgedIgnored > 0)
    parts.push(
      `${verdict.unjudgedIgnored} ignored entr${verdict.unjudgedIgnored === 1 ? 'y' : 'ies'} not judged: prepared before the engine recorded what the preparation left`,
    );
  return parts.join('; ');
}
