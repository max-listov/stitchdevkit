import type { StageCapture } from '../../engine/command.ts';
import type { HostAppsReadOptions } from '../read-options.ts';
import type { HostAppsPm2Observation } from './observation.ts';
import {
  type Pm2ObservationFailure,
  pm2ObservationFailure,
} from './observation-failure.ts';
import { pm2HostInstance, pm2HostMonit } from './process.ts';
import type { Pm2ManagerScope } from './scope.ts';
import {
  createPm2InventoryReader,
  type Pm2InventoryReader,
  type Pm2ScopedInventory,
} from './scoped-inventory.ts';

type Pm2Inventory = Extract<Pm2ScopedInventory, { status: 'ok' }>;

export function createBoundedPm2Observer(
  input: {
    capture?: StageCapture;
    pm2Command?: string;
    scopes?: readonly Pm2ManagerScope[];
    inventory?: Pm2InventoryReader;
  } = {},
) {
  const inventory = input.inventory ?? createPm2InventoryReader(input);
  const unavailable = (failure: Pm2ObservationFailure): HostAppsPm2Observation => ({
    status: 'unavailable',
    pid: null,
    restarts: null,
    uptimeMs: null,
    releaseSha: null,
    releaseRoot: null,
    failure,
  });

  async function readProcesses(options: HostAppsReadOptions = {}) {
    const read = await inventory(options);
    return read.status === 'ok'
      ? ({ status: 'ok', inventories: [read] } satisfies {
          status: 'ok';
          inventories: Pm2Inventory[];
        })
      : ({ status: 'unavailable', failure: pm2ObservationFailure(read) } satisfies {
          status: 'unavailable';
          failure: Pm2ObservationFailure;
        });
  }

  function project(
    inventories: readonly Pm2Inventory[],
    processName: string,
  ): HostAppsPm2Observation {
    const rejected = inventories.flatMap((inventory) =>
      inventory.rejected.filter((row) => row.name === null || row.name === processName),
    );
    if (rejected.length > 0)
      return unavailable(
        pm2ObservationFailure({
          reason: 'invalid-row',
          rowIndices: rejected.map((row) => row.index),
        }),
      );
    const processes = inventories.flatMap((inventory) => inventory.processes);
    const matches = processes.filter((process) => process.name === processName);
    if (matches.length !== 1) {
      return matches.length === 0
        ? {
            status: 'missing',
            pid: null,
            restarts: null,
            uptimeMs: null,
            releaseSha: null,
            releaseRoot: null,
          }
        : unavailable(pm2ObservationFailure({ reason: 'ambiguous' }));
    }
    const [process] = matches;
    if (!process)
      return {
        status: 'missing',
        pid: null,
        restarts: null,
        uptimeMs: null,
        releaseSha: null,
        releaseRoot: null,
      };
    const missingMetadata: ('releaseSha' | 'releaseRoot')[] = [];
    if (process.pm2_env.DEVKIT_RELEASE_SHA === undefined)
      missingMetadata.push('releaseSha');
    if (process.pm2_env.DEVKIT_RELEASE_ROOT === undefined)
      missingMetadata.push('releaseRoot');
    return {
      status: process.pm2_env.status === 'online' ? 'running' : 'stopped',
      pid: process.pid ?? null,
      restarts: process.pm2_env.restart_time,
      uptimeMs:
        process.pm2_env.pm_uptime > 0
          ? Math.max(0, Date.now() - process.pm2_env.pm_uptime)
          : null,
      releaseSha: process.pm2_env.DEVKIT_RELEASE_SHA ?? null,
      releaseRoot: process.pm2_env.DEVKIT_RELEASE_ROOT ?? null,
      instance: pm2HostInstance(process),
      ...pm2HostMonit(process),
      ...(missingMetadata.length > 0
        ? {
            failure: pm2ObservationFailure({
              reason: 'metadata-missing',
              missingMetadata,
            }),
          }
        : {}),
    };
  }

  return {
    async observe(
      processName: string,
      options: HostAppsReadOptions = {},
    ): Promise<HostAppsPm2Observation> {
      const processes = await readProcesses(options);
      options.signal?.throwIfAborted();
      return processes.status === 'ok'
        ? project(processes.inventories, processName)
        : unavailable(processes.failure);
    },
    async observeMany(
      processNames: readonly string[],
      options: HostAppsReadOptions = {},
    ) {
      const names = [...new Set(processNames)].sort();
      const processes = await readProcesses(options);
      options.signal?.throwIfAborted();
      return new Map(
        names.map((name) => [
          name,
          processes.status === 'ok'
            ? project(processes.inventories, name)
            : unavailable(processes.failure),
        ]),
      );
    },
  };
}
