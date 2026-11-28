import { runStageCommand, type StageCapture } from '../../engine/command.ts';
import type { HostAppsReadOptions } from '../read-options.ts';
import {
  type Pm2InventoryUnavailable,
  pm2DaemonProbe,
  readPm2HostInventory,
} from './inventory.ts';
import { Pm2ReadError } from './pm2-rpc-read.ts';
import type { Pm2HostProcess } from './process.ts';
import { type Pm2ManagerScope, pm2ProcessScope } from './scope.ts';

export type Pm2ScopedInventory =
  | Pm2InventoryUnavailable
  | {
      status: 'ok';
      processes: Pm2HostProcess[];
      rejected: { index: number; name: string | null }[];
      scopes: readonly Pm2ManagerScope[];
    };
export type Pm2InventoryReader = (
  options?: HostAppsReadOptions,
) => Promise<Pm2ScopedInventory>;

/** A partial manager read grants neither absence nor mutation authority. */
export function createPm2InventoryReader(
  input: {
    capture?: StageCapture;
    pm2Command?: string;
    scopes?: readonly Pm2ManagerScope[];
  } = {},
): Pm2InventoryReader {
  const command = input.pm2Command ?? 'pm2';
  const capture = input.capture ?? runStageCommand;
  return async (options = {}) => {
    const declarations =
      input.scopes === undefined
        ? [undefined]
        : input.scopes.filter(
            (scope, index, all) =>
              all.findIndex(
                (s) => s.managerScope === scope.managerScope && s.osUid === scope.osUid,
              ) === index,
          );
    if (declarations.length === 0)
      return {
        status: 'unavailable',
        reason: 'daemon-unknown',
        cause: new Pm2ReadError('pm2-read-scope-invalid'),
      };
    const reads = await Promise.all(
      declarations.map((scope) =>
        readPm2HostInventory({
          command,
          capture,
          options,
          ...(scope || !input.capture ? { daemon: pm2DaemonProbe(command, scope) } : {}),
        }),
      ),
    );
    options.signal?.throwIfAborted();
    const processes: Pm2HostProcess[] = [];
    const rejected: { index: number; name: string | null }[] = [];
    const scopes: Pm2ManagerScope[] = [];
    for (const [index, read] of reads.entries()) {
      if (read.status !== 'ok') return read;
      processes.push(...read.processes);
      rejected.push(...read.rejected);
      const scope = read.scope ?? declarations[index];
      if (
        scope &&
        !scopes.some(
          (s) => s.managerScope === scope.managerScope && s.osUid === scope.osUid,
        )
      )
        scopes.push(scope);
    }
    scopes.sort(
      (a, b) => a.managerScope.localeCompare(b.managerScope) || a.osUid - b.osUid,
    );
    processes.sort((a, b) => {
      const left = pm2ProcessScope(a);
      const right = pm2ProcessScope(b);
      return (
        (left?.managerScope ?? '').localeCompare(right?.managerScope ?? '') ||
        (left?.osUid ?? -1) - (right?.osUid ?? -1) ||
        a.name.localeCompare(b.name) ||
        a.pm_id - b.pm_id
      );
    });
    return { status: 'ok', processes, rejected, scopes };
  };
}
