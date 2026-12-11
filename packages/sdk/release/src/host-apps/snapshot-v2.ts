import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  HostAppRowSchema,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from './contract.ts';

/**
 * `host-apps-snapshot/v2`, the snapshot as readers before DevKit 0.310.0 parse it: strictly, so a
 * row field or a state they do not know fails their whole read.
 *
 * A node answers `v2` to a reader that does not ask for `v3` (`snapshotSchema` of the read
 * request), and a reader that asks reads a node of an older DevKit, which refuses the request
 * field, in `v2` and lifts it (`liftHostAppsSnapshotV2`). Both halves exist for one release:
 * nodes and readers of 0.310.x meet those of 0.309.x during the rollout of 0.310.0, and not after
 * it. They are removed in the first release after `HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE`.
 */
export const HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE = '2027-03-01';

export const HOST_APPS_SNAPSHOT_V3 = 'host-apps-snapshot/v3';

const HostMetricEvidenceV2Schema = z.strictObject({
  status: z.enum([
    'measured',
    'warming',
    'reset',
    'stale',
    'unavailable',
    'observer-failed',
    'unsupported',
  ]),
  source: z.enum(['systemd-cgroup', 'none']),
  capturedAt: UtcInstantSchema,
  sampleWindowMs: z.number().positive().max(10_000).nullable(),
});

const UnmeasuredMetricEvidenceV2: z.infer<typeof HostMetricEvidenceV2Schema> = {
  status: 'unavailable',
  source: 'none',
  capturedAt: '1970-01-01T00:00:00.000Z',
  sampleWindowMs: null,
};

const HostAppRowV2Schema = HostAppRowSchema.omit({
  nextRestartDelayMs: true,
  schedule: true,
  traffic: true,
}).extend({
  state: HostAppRowSchema.shape.state.exclude(['crash-looping', 'scheduled']),
  metricEvidence: z
    .strictObject({
      cpuUsageNSec: HostMetricEvidenceV2Schema.default(UnmeasuredMetricEvidenceV2),
      cpuPercent: HostMetricEvidenceV2Schema.default(UnmeasuredMetricEvidenceV2),
      memoryCurrentBytes: HostMetricEvidenceV2Schema.default(UnmeasuredMetricEvidenceV2),
      memoryPeakBytes: HostMetricEvidenceV2Schema.default(UnmeasuredMetricEvidenceV2),
      memoryHighBytes: HostMetricEvidenceV2Schema.default(UnmeasuredMetricEvidenceV2),
      memoryLimitBytes: HostMetricEvidenceV2Schema.default(UnmeasuredMetricEvidenceV2),
      tasksCurrent: HostMetricEvidenceV2Schema.default(UnmeasuredMetricEvidenceV2),
    })
    .default({
      cpuUsageNSec: UnmeasuredMetricEvidenceV2,
      cpuPercent: UnmeasuredMetricEvidenceV2,
      memoryCurrentBytes: UnmeasuredMetricEvidenceV2,
      memoryPeakBytes: UnmeasuredMetricEvidenceV2,
      memoryHighBytes: UnmeasuredMetricEvidenceV2,
      memoryLimitBytes: UnmeasuredMetricEvidenceV2,
      tasksCurrent: UnmeasuredMetricEvidenceV2,
    }),
});

/** A `v3` state in the words of `v2`: a crash loop is `failed`, an armed schedule `running`. */
function stateV2(state: HostAppsSnapshot['rows'][number]['state']) {
  if (state === 'crash-looping') return 'failed';
  if (state === 'scheduled') return 'running';
  return state;
}

function metricEvidenceV2(
  metric: HostAppsSnapshot['rows'][number]['metricEvidence'][keyof HostAppsSnapshot['rows'][number]['metricEvidence']],
): z.infer<typeof HostMetricEvidenceV2Schema> {
  return {
    ...metric,
    source: metric.source === 'systemd-cgroup' ? 'systemd-cgroup' : 'none',
  };
}

export const HostAppsSnapshotV2Schema = HostAppsSnapshotSchema.extend({
  schema: z.literal('host-apps-snapshot/v2'),
  rows: z.array(HostAppRowV2Schema),
}).describe(
  `host-apps-snapshot/v2, answered for one release and removed after ${HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE}`,
);
export type HostAppsSnapshotV2 = z.infer<typeof HostAppsSnapshotV2Schema>;

/**
 * The snapshot a `v2` reader is given: no restart delay, no schedule and no traffic; a crash loop reads as
 * `failed` and an armed schedule as `running`.
 */
export function hostAppsSnapshotV2(snapshot: HostAppsSnapshot): HostAppsSnapshotV2 {
  return {
    ...snapshot,
    schema: 'host-apps-snapshot/v2',
    rows: snapshot.rows.map(
      ({
        nextRestartDelayMs: _delay,
        schedule: _schedule,
        traffic: _traffic,
        metricEvidence,
        ...row
      }) => ({
        ...row,
        state: stateV2(row.state),
        metricEvidence: {
          cpuUsageNSec: metricEvidenceV2(metricEvidence.cpuUsageNSec),
          cpuPercent: metricEvidenceV2(metricEvidence.cpuPercent),
          memoryCurrentBytes: metricEvidenceV2(metricEvidence.memoryCurrentBytes),
          memoryPeakBytes: metricEvidenceV2(metricEvidence.memoryPeakBytes),
          memoryHighBytes: metricEvidenceV2(metricEvidence.memoryHighBytes),
          memoryLimitBytes: metricEvidenceV2(metricEvidence.memoryLimitBytes),
          tasksCurrent: metricEvidenceV2(metricEvidence.tasksCurrent),
        },
      }),
    ),
  };
}

/**
 * A snapshot of any node in the window: `v3`, or the `v2` an older node prints, read as `v3`.
 */
export const HostAppsSnapshotOfAnyNodeSchema = z.union([
  HostAppsSnapshotSchema,
  HostAppsSnapshotV2Schema.transform((snapshot) => liftHostAppsSnapshotV2(snapshot)),
]);

/** A `v2` answer of an older node, read as `v3`: it knows no restart delay and no crash loop. */
export function liftHostAppsSnapshotV2(snapshot: HostAppsSnapshotV2): HostAppsSnapshot {
  return {
    ...snapshot,
    schema: HOST_APPS_SNAPSHOT_V3,
    rows: snapshot.rows.map((row) => ({ ...row, nextRestartDelayMs: null })),
  };
}
