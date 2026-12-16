import { lstat, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing, lstatOrNull } from '../../../../src/fs-presence.ts';
import { KebabIdentifierSchema } from '../../contract/primitives.ts';
import type { NodeRouteLoggingOwnership } from '../../contract/route-logging.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import {
  routeLogGenerationConfigDigest,
  sharedSecurityRouteLogSource,
} from '../route/route-logging.ts';
import { withNodeStateLock } from '../state-lock.ts';
import {
  type OwnedLogGenerationState,
  OwnedLogGenerationStateSchema,
} from './log-generation-contract.ts';
import { ownedLogStateFile, writeOwnedLogState } from './log-generation-storage.ts';

interface DigestTransition {
  readonly from: string;
  readonly to: string;
}

type PlannedLedgerChange =
  | {
      readonly kind: 'update';
      readonly file: string;
      readonly previous: OwnedLogGenerationState;
      readonly next: OwnedLogGenerationState;
      readonly digestRewritten: boolean;
    }
  | {
      readonly kind: 'move';
      readonly fromDir: string;
      readonly fromFile: string;
      readonly toDir: string;
      readonly toFile: string;
      readonly previous: OwnedLogGenerationState;
      readonly next: OwnedLogGenerationState;
      readonly digestRewritten: boolean;
    };

export interface RouteLogOwnerRenameOutcome {
  readonly status: 'unchanged' | 'migrated';
  readonly updatedSources: readonly string[];
  readonly movedSecurity: boolean;
  readonly rewrittenDigests: readonly string[];
}

function logGenerationsRoot(stateRoot: string): string {
  if (!path.isAbsolute(stateRoot) || path.normalize(stateRoot) !== stateRoot) {
    throw new Error('route-log-rename-state-root: canonical absolute path required');
  }
  return path.join(stateRoot, 'runtime', 'log-generations');
}

async function listLedgerKeys(root: string): Promise<string[]> {
  const rootStat = await lstatOrNull(root);
  if (rootStat === null) return [];
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`route-log-rename-symlink: ${root}`);
  }
  const names = (await readdir(root)).sort();
  const keys: string[] = [];
  for (const name of names) {
    const entryPath = path.join(root, name);
    const entryStat = await lstat(entryPath);
    if (entryStat.isSymbolicLink()) {
      throw new Error(`route-log-rename-symlink: ${entryPath}`);
    }
    if (!entryStat.isDirectory()) continue;
    const statePath = path.join(entryPath, 'state.json');
    const stateStat = await lstatOrNull(statePath);
    if (stateStat === null) continue;
    if (stateStat.isSymbolicLink() || !stateStat.isFile()) {
      throw new Error(`route-log-rename-symlink: ${statePath}`);
    }
    keys.push(name);
  }
  return keys;
}

function securityDigestTransition(
  ownership: NodeRouteLoggingOwnership | undefined,
  from: string,
  to: string,
): DigestTransition | null {
  if (!ownership) return null;
  const fromOwner: NodeRouteLoggingOwnership = { ...ownership, nodeId: from };
  const toOwner: NodeRouteLoggingOwnership = { ...ownership, nodeId: to };
  const dummyInventory = { writerConfigSha256: '0'.repeat(64) };
  return {
    from: routeLogGenerationConfigDigest({
      source: sharedSecurityRouteLogSource(fromOwner),
      inventory: dummyInventory,
      ownership: fromOwner,
    }),
    to: routeLogGenerationConfigDigest({
      source: sharedSecurityRouteLogSource(toOwner),
      inventory: dummyInventory,
      ownership: toOwner,
    }),
  };
}

async function readAndPlanChanges(input: {
  stateRoot: string;
  from: string;
  to: string;
  keys: readonly string[];
  nowIso: string;
  securityDigest: DigestTransition | null;
  configDigests: ReadonlyMap<string, DigestTransition> | undefined;
}): Promise<PlannedLedgerChange[]> {
  const { stateRoot, from, to, keys, nowIso, securityDigest, configDigests } = input;
  const root = logGenerationsRoot(stateRoot);
  const oldWriter = `nginx-${from}`;
  const newWriter = `nginx-${to}`;
  const oldSecurityId = `nginx-security-${from}`;
  const newSecurityId = `nginx-security-${to}`;
  const newSecurityFile = ownedLogStateFile(stateRoot, newSecurityId);
  const newSecurityDir = path.dirname(newSecurityFile);
  const newSecurityDirStat = await lstatOrNull(newSecurityDir);
  if (newSecurityDirStat?.isSymbolicLink()) {
    throw new Error(`route-log-rename-symlink: ${newSecurityDir}`);
  }
  const newSecurityStat = await lstatOrNull(newSecurityFile);
  if (newSecurityStat?.isSymbolicLink()) {
    throw new Error(`route-log-rename-symlink: ${newSecurityFile}`);
  }
  const nowMs = Date.parse(nowIso);
  const changes: PlannedLedgerChange[] = [];

  for (const key of keys) {
    const dir = path.join(root, key);
    const file = path.join(dir, 'state.json');
    let state: OwnedLogGenerationState;
    try {
      const raw = await readFile(file, 'utf8');
      state = OwnedLogGenerationStateSchema.parse(JSON.parse(raw));
    } catch (cause) {
      throw new Error(`route-log-rename-ledger-corrupt: ${key}`, { cause });
    }
    if (sha256Hex(state.sourceId) !== key) {
      throw new Error(`route-log-rename-key-mismatch: ${key}`);
    }
    if (state.sourceId === oldSecurityId) {
      if (state.writerRevision !== oldWriter) {
        throw new Error(
          `route-log-rename-writer-mismatch: ${state.sourceId} (${state.writerRevision})`,
        );
      }
      if (state.pending !== null) {
        throw new Error(`route-log-rename-pending: ${state.sourceId}`);
      }
      if (nowMs < Date.parse(state.capturedAt)) {
        throw new Error(`route-log-rename-clock-backwards: ${state.sourceId}`);
      }
      if (newSecurityStat !== null) {
        throw new Error(`route-log-rename-target-exists: ${newSecurityId}`);
      }
      const digestRewritten =
        securityDigest !== null && state.configDigest === securityDigest.from;
      changes.push({
        kind: 'move',
        fromDir: dir,
        fromFile: file,
        toDir: newSecurityDir,
        toFile: newSecurityFile,
        previous: state,
        digestRewritten,
        next: {
          ...state,
          sourceId: newSecurityId,
          writerRevision: newWriter,
          ...(digestRewritten && securityDigest
            ? { configDigest: securityDigest.to }
            : {}),
          capturedAt: nowIso,
          revision: state.revision + 1,
        },
      });
      continue;
    }
    if (state.sourceId === newSecurityId) {
      if (state.writerRevision !== newWriter) {
        throw new Error(
          `route-log-rename-writer-mismatch: ${state.sourceId} (${state.writerRevision})`,
        );
      }
      continue;
    }
    if (!state.writerRevision.startsWith('nginx-')) {
      /* Non-nginx runtime generation ledgers are independent of routes.logging. */
      continue;
    }
    if (state.writerRevision === newWriter) {
      continue;
    }
    if (state.writerRevision !== oldWriter) {
      throw new Error(
        `route-log-rename-unexpected-writer: ${state.sourceId} (${state.writerRevision})`,
      );
    }
    if (
      !state.sourceId.startsWith('nginx-access-') &&
      !state.sourceId.startsWith('nginx-error-')
    ) {
      throw new Error(
        `route-log-rename-unexpected-writer: ${state.sourceId} (${state.writerRevision})`,
      );
    }
    if (state.pending !== null) {
      throw new Error(`route-log-rename-pending: ${state.sourceId}`);
    }
    if (nowMs < Date.parse(state.capturedAt)) {
      throw new Error(`route-log-rename-clock-backwards: ${state.sourceId}`);
    }
    const transition = configDigests?.get(state.sourceId);
    const digestRewritten =
      transition !== undefined && state.configDigest === transition.from;
    changes.push({
      kind: 'update',
      file,
      previous: state,
      digestRewritten,
      next: {
        ...state,
        writerRevision: newWriter,
        ...(digestRewritten && transition ? { configDigest: transition.to } : {}),
        capturedAt: nowIso,
        revision: state.revision + 1,
      },
    });
  }
  return changes;
}

function withSortedKernelLocks<T>(
  lockFiles: readonly string[],
  work: () => Promise<T>,
): Promise<T> {
  const unique = [...new Set(lockFiles)].sort();
  const acquire = (index: number): Promise<T> => {
    const file = unique[index];
    return file === undefined
      ? work()
      : withKernelFileLock(file, () => acquire(index + 1));
  };
  return acquire(0);
}

/**
 * Atomically migrates nginx route-log generation ledgers when a node changes `routes.logging.nodeId`
 * from `from` to `to`: rewrites `writerRevision` on project route logs and moves the shared
 * `nginx-security-<from>` ledger to `nginx-security-<to>`. Validates every ledger before writing
 * and rolls back written entries in reverse order on any write failure.
 */
export async function renameRouteLogOwner(input: {
  stateRoot: string;
  from: string;
  to: string;
  ownership?: NodeRouteLoggingOwnership;
  configDigests?: ReadonlyMap<string, DigestTransition>;
  dryRun?: boolean;
  now?: () => Date;
  writeState?: typeof writeOwnedLogState;
}): Promise<RouteLogOwnerRenameOutcome> {
  const from = KebabIdentifierSchema.parse(input.from);
  const to = KebabIdentifierSchema.parse(input.to);
  if (from === to) {
    return {
      status: 'unchanged',
      updatedSources: [],
      movedSecurity: false,
      rewrittenDigests: [],
    };
  }
  const root = logGenerationsRoot(input.stateRoot);
  const nowIso = (input.now ?? (() => new Date()))().toISOString();
  const securityDigest = securityDigestTransition(input.ownership, from, to);
  if (input.dryRun) {
    const keys = await listLedgerKeys(root);
    const changes = await readAndPlanChanges({
      stateRoot: input.stateRoot,
      from,
      to,
      keys,
      nowIso,
      securityDigest,
      configDigests: input.configDigests,
    });
    return {
      status: changes.length === 0 ? 'unchanged' : 'migrated',
      updatedSources: changes.map((change) => change.next.sourceId),
      movedSecurity: changes.some((change) => change.kind === 'move'),
      rewrittenDigests: changes
        .filter((change) => change.digestRewritten)
        .map((change) => change.next.sourceId),
    };
  }
  const writeState = input.writeState ?? writeOwnedLogState;
  const newSecurityFile = ownedLogStateFile(input.stateRoot, `nginx-security-${to}`);
  const newSecurityDir = path.dirname(newSecurityFile);
  const oldSecurityKey = sha256Hex(`nginx-security-${from}`);

  return withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'route-log-owner' },
    async () => {
      const initialKeys = await listLedgerKeys(root);
      if (initialKeys.length === 0) {
        return {
          status: 'unchanged',
          updatedSources: [],
          movedSecurity: false,
          rewrittenDigests: [],
        };
      }
      const newSecurityDirStat = await lstatOrNull(newSecurityDir);
      if (newSecurityDirStat !== null && !newSecurityDirStat.isDirectory()) {
        throw new Error(`route-log-rename-symlink: ${newSecurityDir}`);
      }
      const newSecurityDirExisted = newSecurityDirStat !== null;
      const lockFiles = initialKeys.map((key) => path.join(root, key, 'state.json.lock'));
      if (initialKeys.includes(oldSecurityKey)) {
        lockFiles.push(`${newSecurityFile}.lock`);
      }
      let retiredSecurityDir: string | null = null;
      let outcome: RouteLogOwnerRenameOutcome;
      try {
        outcome = await withSortedKernelLocks(lockFiles, async () => {
          const lockedKeys = await listLedgerKeys(root);
          if (
            lockedKeys.length !== initialKeys.length ||
            lockedKeys.some((key, index) => key !== initialKeys[index])
          ) {
            throw new Error(
              'route-log-rename-concurrent-change: ledger set changed while acquiring locks',
            );
          }
          const changes = await readAndPlanChanges({
            stateRoot: input.stateRoot,
            from,
            to,
            keys: lockedKeys,
            nowIso,
            securityDigest,
            configDigests: input.configDigests,
          });
          if (changes.length === 0) {
            return {
              status: 'unchanged',
              updatedSources: [],
              movedSecurity: false,
              rewrittenDigests: [],
            };
          }
          const applied: Array<{ change: PlannedLedgerChange; removedSource: boolean }> =
            [];
          try {
            for (const change of changes) {
              if (change.kind === 'update') {
                await writeState(change.file, change.next);
                applied.push({ change, removedSource: false });
              } else {
                await mkdirExactMode(change.toDir, { mode: 0o750, recursive: true });
                await writeState(change.toFile, change.next);
                const record = { change, removedSource: false };
                applied.push(record);
                await rm(change.fromFile);
                record.removedSource = true;
                retiredSecurityDir = change.fromDir;
              }
            }
          } catch (error) {
            for (const entry of applied.reverse()) {
              if (entry.change.kind === 'update') {
                await writeOwnedLogState(
                  entry.change.file,
                  entry.change.previous,
                  // tolerates: best-effort rollback so the original write failure stays primary.
                ).catch(() => undefined);
              } else {
                if (entry.removedSource) {
                  await writeOwnedLogState(
                    entry.change.fromFile,
                    entry.change.previous,
                    // tolerates: best-effort rollback so the original write failure stays primary.
                  ).catch(() => undefined);
                }
                await rm(
                  entry.change.toFile,
                  { force: true },
                  // tolerates: best-effort rollback cleanup of staged destination state.
                ).catch(() => undefined);
              }
            }
            retiredSecurityDir = null;
            throw error;
          }
          return {
            status: 'migrated',
            updatedSources: changes.map((change) => change.next.sourceId),
            movedSecurity: changes.some((change) => change.kind === 'move'),
            rewrittenDigests: changes
              .filter((change) => change.digestRewritten)
              .map((change) => change.next.sourceId),
          };
        });
      } catch (error) {
        if (!newSecurityDirExisted && (await lstatOrNull(newSecurityFile)) === null) {
          await rm(
            `${newSecurityFile}.lock`,
            { force: true },
            // tolerates: lock cleanup after a failed rename before any state was written.
          ).catch(() => undefined);
          await rmdir(newSecurityDir).catch((cleanupError: unknown) => {
            // tolerates: missing or non-empty directory if a concurrent writer created another file.
            if (isMissing(cleanupError)) return;
          });
        }
        throw error;
      }
      if (retiredSecurityDir !== null) {
        await rm(
          path.join(retiredSecurityDir, 'state.json.lock'),
          { force: true },
          // tolerates: stale lock cleanup after retiring the old security ledger directory.
        ).catch(() => undefined);
        // tolerates: archived superseded ledger files or concurrent entries keep the old directory.
        await rmdir(retiredSecurityDir).catch(() => undefined);
      }
      return outcome;
    },
  );
}
