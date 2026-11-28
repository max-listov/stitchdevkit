import type { HostAppsRestartResult } from '../contract-events.ts';
import type { HostAppsControlOptions } from '../control-options.ts';
import type { HostAppProcessInstance } from '../process-instance.ts';
import type { HostAppsReadOptions } from '../read-options.ts';
import type { HostAppsPm2Observation } from './observation.ts';

/**
 * What a node can observe for a deployment it does not supervise itself.
 *
 * The adapter used to be a property of the whole host: a machine was either a
 * `systemd` node or a `pm2` one, and production never
 * discovered PM2 at all. That made "we do not touch what already runs under
 * PM2" mean "this program does not work on that machine" — every deployment on a
 * host with one PM2 product stayed outside the node.
 *
 * A deployment's adapter follows its own target instead. The observer is bounded and
 * catalog-authorized: it is asked about one declared process name, never about
 * everything PM2 happens to be running, because discovery is not desired state.
 */
/*
 * `uptimeMs` is optional because an adapter may not know it, and absent stays
 * `null` — but PM2 answers it in the same `jlist` the rest of this comes from,
 * and this package's own process path already computes it. Dropping it here
 * left every catalog row with a null age while the neighbouring path had the
 * number, and a consumer building a liveness verdict lost the first sign of a
 * crash loop: `restarts` resets on delete-and-start, so a process failing every
 * twenty seconds since it was recreated reports zero restarts and gives itself
 * away only by how long it has been alive.
 */
export interface HostAppsPm2Observer {
  observe(
    processName: string,
    options?: HostAppsReadOptions,
  ): Promise<HostAppsPm2Observation>;
  observeMany?(
    processNames: readonly string[],
    options?: HostAppsReadOptions,
  ): Promise<ReadonlyMap<string, HostAppsPm2Observation>>;
}

export type HostAppsPm2ControlResult =
  | Extract<HostAppsRestartResult, { status: 'unsupported-contract' }>
  | Extract<HostAppsRestartResult, { status: 'cancelled' }>
  | { status: 'restarted' }
  | { status: 'not-found' | 'ambiguous-target' | 'stale-revision' | 'failed' }
  | { status: 'not-ready'; reason: 'readiness-timeout' };

/**
 * Mutating half of the bounded PM2 adapter.
 *
 * The catalog operator owns selector resolution, revision fencing and the
 * durable intent journal. The adapter receives only the process name and exact
 * release binding already authorized by the active manifest; no caller path,
 * PM2 id or command crosses this boundary.
 */
export interface HostAppsPm2Controller {
  restart(
    input: {
      processName: string;
      expectedReleaseSha: string;
      expectedReleaseRoot: string;
      expectedInstance?: HostAppProcessInstance;
    },
    options?: HostAppsControlOptions,
  ): Promise<HostAppsPm2ControlResult>;
}
