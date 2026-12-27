import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  type HostAppRow,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from './contract.ts';

/**
 * The row fields that are measurements rather than state.
 *
 * They move on every read — a CPU percentage, a memory figure, an uptime that
 * grows by the poll interval — so a revision that included them would never
 * repeat, and a conditional read keyed on it would always answer in full.
 * What an alarm is built from stays in: state, incident, pid and the restart
 * counter, so a crash or a restart changes the revision.
 */
const HOST_APP_ROW_METRIC_FIELDS: readonly (keyof HostAppRow)[] = [
  'uptimeMs',
  'cpuUsageNSec',
  'cpuUsageNSecExact',
  'cpuPercent',
  'memoryCurrentBytes',
  'memoryPeakBytes',
  'memoryHighBytes',
  'memoryLimitBytes',
  'tasksCurrent',
  'metricEvidence',
];

export const HostAppsConditionalReadBaseSchema = z.object({
  schema: z.literal('host-apps-conditional-read/v1'),
  revision: Sha256HexSchema,
  observedAt: UtcInstantSchema,
});

/**
 * The opt-in conditional answer. The ordinary read keeps its exact
 * snapshot shape; only a caller that sends `knownRevision`
 * receives this envelope. A `full` answer carries the whole snapshot, metrics
 * included, so a caller that wants the live figures asks with `null`.
 */
export const HostAppsConditionalReadResultSchema = z.discriminatedUnion('status', [
  HostAppsConditionalReadBaseSchema.extend({
    status: z.literal('full'),
    snapshot: HostAppsSnapshotSchema,
  }).strict(),
  HostAppsConditionalReadBaseSchema.extend({ status: z.literal('unchanged') }).strict(),
]);

/**
 * What an application says about itself, without its heartbeat.
 *
 * A managed application reports every few seconds, and each report carries a
 * clock, its own revision counter and request tallies: measured on a production
 * node, three of nine rows changed on every 30-second read through these fields
 * alone. Lifecycle, health, readiness, resources, the restart set, the epoch (a
 * new one is a restarted application) and whether it accepts work stay in.
 */
function applicationState(application: HostAppRow['application']) {
  if (application?.state.status !== 'observed') return application;
  const observed = application.state.value;
  if (observed.schema === 'managed-application-runtime-snapshot-state/v1') {
    const { reportedAt: _reportedAt, snapshot, ...identity } = observed;
    const {
      capturedAt: _capturedAt,
      changedAt: _changedAt,
      revision: _revision,
      admission,
      ...state
    } = snapshot;
    return {
      ...application,
      state: {
        status: 'observed',
        value: { ...identity, snapshot: { ...state, accepting: admission.accepting } },
      },
    };
  }
  const { reportedAt: _reportedAt, lifecycle, ...state } = observed;
  return {
    ...application,
    state: {
      status: 'observed',
      value: {
        ...state,
        lifecycle:
          lifecycle.status === 'observed'
            ? { status: 'observed', state: lifecycle.value.state }
            : lifecycle,
      },
    },
  };
}

/**
 * Hash the state an alarm is built from, and nothing that moves on its own.
 *
 * `capturedAt` and `engineFreshness.checkedAt` say when, not what; the row
 * metrics are measurements, and so is an application's heartbeat. Generation
 * makes a restarted owner answer one full snapshot, and caller binds a baseline
 * to the authorization identity that received it — the same two bindings as the
 * node-plane revision.
 */
export function hostAppsStateRevision(input: {
  generation: string;
  caller: string | null;
  snapshot: HostAppsSnapshot;
}): string {
  const { capturedAt: _capturedAt, engineFreshness, rows, ...state } = input.snapshot;
  const metricFields = new Set<string>(HOST_APP_ROW_METRIC_FIELDS);
  return canonicalDigest({
    generation: input.generation,
    caller: input.caller,
    snapshot: {
      ...state,
      engineFreshness: engineFreshness
        ? (({ checkedAt: _checkedAt, ...semantic }) => semantic)(engineFreshness)
        : null,
      rows: rows.map((row) =>
        Object.fromEntries(
          Object.entries({
            ...row,
            ...(row.application === undefined
              ? {}
              : { application: applicationState(row.application) }),
          }).filter(([field]) => !metricFields.has(field)),
        ),
      ),
    },
  });
}
