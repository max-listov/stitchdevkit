import { randomUUID } from 'node:crypto';
import { readFile, readlink, rename, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { isMissing, lstatOrNull, readTextOrNull } from '../../../../src/index.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
  type StageRun,
} from '../../engine/command.ts';
import {
  activateRuntimeOwnerLaunchAgent,
  type LaunchdController,
  RUNTIME_OWNER_LAUNCHD_LABEL,
} from '../../host-apps/launchd.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { launchctlCapture, launchctlRun } from '../../supervisor/launchctl-stage.ts';
import { xml } from '../update/launch-agent.ts';
import { callResidentNodeRead, residentNodeReadRequest } from './node-read-client.ts';

type SavedFile =
  | { file: string; kind: 'absent' }
  | { file: string; kind: 'link'; target: string }
  | { file: string; kind: 'file'; bytes: Buffer; mode: number };

async function capture(file: string): Promise<SavedFile> {
  const stat = await lstatOrNull(file);
  if (!stat) return { file, kind: 'absent' };
  if (stat.isSymbolicLink()) return { file, kind: 'link', target: await readlink(file) };
  if (!stat.isFile()) throw new Error(`resident-install-unsupported-file: ${file}`);
  return { file, kind: 'file', bytes: await readFile(file), mode: stat.mode & 0o777 };
}

async function restore(saved: SavedFile): Promise<void> {
  if (saved.kind === 'absent') {
    await unlink(saved.file).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
  } else if (saved.kind === 'file') {
    await writeFileAtomic(saved.file, saved.bytes, { mode: saved.mode });
  } else {
    const temporary = `${saved.file}.${randomUUID()}.restore`;
    await symlink(saved.target, temporary);
    try {
      await rename(temporary, saved.file);
    } finally {
      await unlink(temporary).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
    }
  }
}

async function catalogBytes(file: string): Promise<Buffer | null> {
  const saved = await capture(file);
  if (saved.kind === 'absent') return null;
  if (saved.kind !== 'file') throw new Error('resident-install-catalog-is-not-regular');
  return saved.bytes;
}

async function restoreResidentReader(
  input: Parameters<typeof residentInstallTransaction>[0],
  previousReaderRoot: string | null,
): Promise<void> {
  const unit = input.paths.readServiceUnit;
  if (!unit) return;
  if (input.platform === 'darwin') {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error('resident-install-rollback-owner-unavailable');
    if (!previousReaderRoot) {
      const manager = input.launchd ?? {
        run: runStageCommand,
        capture: runStageCommand,
      };
      const service = `gui/${uid}/${RUNTIME_OWNER_LAUNCHD_LABEL}`;
      const loaded = await manager.capture(launchctlCapture(['print', service]));
      if (loaded.exitCode === 0) await manager.run(launchctlRun(['bootout', service]));
      return;
    }
    const restoredPlist = await readTextOrNull(unit);
    const usesBundle =
      input.paths.bundleExecutable !== null &&
      Boolean(restoredPlist?.includes(xml(input.paths.bundleExecutable)));
    await activateRuntimeOwnerLaunchAgent({
      plist: unit,
      executable: path.join(previousReaderRoot, 'node-read-service'),
      ...(usesBundle ? { bundleExecutable: input.paths.bundleExecutable } : {}),
      generation: path.basename(previousReaderRoot),
      uid,
      ...(input.launchd ? { controller: input.launchd } : {}),
    });
  } else {
    const manager = input.systemd ?? {
      run: runStageCommand,
      capture: runStageCommand,
    };
    await manager.run({
      command: 'systemctl',
      args: ['daemon-reload'],
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await manager.run({
      command: 'systemctl',
      args: [previousReaderRoot ? 'restart' : 'stop', 'stitchdevkit-node-read.service'],
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
  if (!previousReaderRoot) return;
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      if (input.platform !== 'darwin') {
        const manager = input.systemd ?? {
          run: runStageCommand,
          capture: runStageCommand,
        };
        const state = await manager.capture({
          command: 'systemctl',
          args: [
            'show',
            'stitchdevkit-node-read.service',
            '--property=MainPID',
            '--value',
          ],
          cwd: '/',
          pathPolicy: 'bounded-system',
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
        });
        const pid = Number(state.stdout.trim());
        if (state.exitCode !== 0 || !Number.isSafeInteger(pid) || pid < 1)
          throw new Error('resident-install-rollback-pid-unavailable');
        const executable = await (
          input.systemd?.readExecutable ??
          ((value: number) => readlink(`/proc/${value}/exe`))
        )(pid);
        if (executable !== path.join(previousReaderRoot, 'stitchdevkit-node'))
          throw new Error('resident-install-rollback-executable-mismatch');
      }
      const response = await callResidentNodeRead(
        residentNodeReadRequest({ operation: 'host-apps-snapshot' }),
        { socketPath: input.paths.residentReadSocket, timeoutMs: 1_000 },
      );
      if (response.status !== 'ok' || response.operation !== 'host-apps-snapshot')
        throw new Error('resident-install-rollback-reader-unavailable');
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(50);
    }
  }
}

/** The caller holds the catalog lock through switch, proof and recovery. */
export function residentInstallTransaction(input: {
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  platform: NodeJS.Platform;
  restoreResident?: boolean;
  systemd?: {
    run: StageRun;
    capture: StageCapture;
    readExecutable?: (pid: number) => Promise<string>;
  };
  launchd?: LaunchdController;
}) {
  let saved: SavedFile[] = [];
  let previousRoot: string | null = null;
  let catalog: Buffer | null = null;
  let catalogRollback: {
    originalBytes: Buffer;
    originalMode: number;
    migratedBytes: Buffer;
  } | null = null;
  let switched = false;
  let rollbackActions: Array<() => Promise<void>> = [];
  let beforeRestoreActions: Array<() => Promise<void>> = [];
  let afterRestoreActions: Array<() => Promise<void>> = [];
  const catalogFile = path.join(input.paths.stateRoot, 'catalog.json');
  const restoreMigratedCatalog = async (): Promise<void> => {
    if (catalogRollback === null) return;
    const target = catalogRollback;
    catalogRollback = null;
    await writeFileAtomic(catalogFile, target.originalBytes, {
      mode: target.originalMode,
      durability: 'directory',
    });
  };
  return {
    async begin(files: string[]) {
      const captured = await Promise.all([...new Set(files)].map(capture));
      const bytes = await catalogBytes(catalogFile);
      const current = captured.find(
        (entry) => entry.file === path.join(input.paths.libraryRoot, 'current'),
      );
      previousRoot =
        current?.kind === 'link'
          ? path.resolve(input.paths.libraryRoot, current.target)
          : null;
      catalog = bytes;
      saved = captured;
    },
    beginSwitch() {
      if (saved.length === 0) throw new Error('resident-install-switch-without-snapshot');
      switched = true;
    },
    onRollback(action: () => Promise<void>) {
      rollbackActions.push(action);
    },
    /** Shared config must undo safely before its referenced declarations can be restored. */
    beforeRestore(action: () => Promise<void>) {
      beforeRestoreActions.push(action);
    },
    /** Recovery steps that depend on restored files on disk (e.g. re-bootstrapping a previous plist). */
    afterRestore(action: () => Promise<void>) {
      afterRestoreActions.push(action);
    },
    /**
     * Records a pre-switch catalog migration so recovery restores the original catalog bytes
     * whether failure occurs before or after the switch, while keeping the external-change fence.
     */
    recordCatalogMigration(migration: {
      originalBytes: Buffer;
      originalMode: number;
      migratedBytes: Buffer;
    }) {
      catalogRollback = migration;
    },
    commit() {
      saved = [];
      catalogRollback = null;
      rollbackActions = [];
      beforeRestoreActions = [];
      afterRestoreActions = [];
    },
    async recover() {
      if (saved.length === 0 || !switched) {
        saved = [];
        if (catalogRollback !== null) {
          const currentCatalog = await catalogBytes(catalogFile);
          if (
            currentCatalog === null ||
            !catalogRollback.migratedBytes.equals(currentCatalog)
          ) {
            throw new Error('resident-install-rollback-refused: catalog changed');
          }
          await restoreMigratedCatalog();
        }
        return;
      }
      const currentCatalog = await catalogBytes(catalogFile);
      if (
        catalog === null
          ? currentCatalog !== null
          : currentCatalog === null || !catalog.equals(currentCatalog)
      ) {
        throw new Error('resident-install-rollback-refused: catalog changed');
      }
      for (const action of beforeRestoreActions.toReversed()) await action();
      beforeRestoreActions = [];
      const failures: unknown[] = [];
      for (const action of rollbackActions.toReversed()) {
        try {
          await action();
        } catch (error) {
          failures.push(error);
        }
      }
      let filesRestored = true;
      if (catalogRollback !== null) {
        try {
          await restoreMigratedCatalog();
        } catch (error) {
          filesRestored = false;
          failures.push(error);
        }
      }
      for (const entry of saved) {
        try {
          await restore(entry);
        } catch (error) {
          filesRestored = false;
          failures.push(error);
        }
      }
      if (filesRestored) {
        for (const action of afterRestoreActions.toReversed()) {
          try {
            await action();
          } catch (error) {
            failures.push(error);
          }
        }
      }
      afterRestoreActions = [];
      if (filesRestored && input.restoreResident !== false) {
        const previousUnit = saved.find(
          (entry) => entry.file === input.paths.readServiceUnit,
        );
        const previousReaderRoot = previousUnit?.kind === 'absent' ? null : previousRoot;
        try {
          await restoreResidentReader(input, previousReaderRoot);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0)
        throw new AggregateError(
          failures,
          `resident-install-rollback-incomplete: ${failures.map((error) => (error instanceof Error ? error.message : String(error))).join('; ')}`,
        );
    },
  };
}
