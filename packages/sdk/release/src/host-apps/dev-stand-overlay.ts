import type { z } from 'zod';
import {
  asValidatedHostAppsSnapshot,
  markValidatedHostAppsSnapshot,
} from '../node/resident/validated-snapshots.ts';
import {
  type HostAppRowSchema,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from './contract.ts';
import type { DevStandSnapshotError } from './dev-stand-discovery.ts';

/*
 * A dev stand overlay adds rows and errors to a snapshot its operator has already validated, and
 * validates only what it adds: validating the whole snapshot again in each layer of the composition
 * (the operator, the overlay, the node plane) was a third of the Zod work of a `node-snapshot-read`
 * on a node of dev stands.
 */

/** The base snapshot, degraded by errors the overlay met before it observed any stand. */
export function withDevStandErrors(
  base: HostAppsSnapshot,
  errors: readonly DevStandSnapshotError[],
): HostAppsSnapshot {
  const next: HostAppsSnapshot = {
    ...base,
    outcome: 'degraded',
    errors: [...base.errors, ...HostAppsSnapshotSchema.shape.errors.parse(errors)],
  };
  return asValidatedHostAppsSnapshot(base) !== null
    ? markValidatedHostAppsSnapshot(next)
    : next;
}

/** The base snapshot with the overlay's rows merged by selector and its errors appended. */
export function withDevStandRows(
  base: HostAppsSnapshot,
  rows: readonly z.input<typeof HostAppRowSchema>[],
  errors: readonly DevStandSnapshotError[],
): HostAppsSnapshot {
  const mergedErrors = [
    ...base.errors,
    ...HostAppsSnapshotSchema.shape.errors.parse(errors),
  ];
  const next: HostAppsSnapshot = {
    ...base,
    outcome: base.outcome === 'degraded' || mergedErrors.length > 0 ? 'degraded' : 'ok',
    rows: [...base.rows, ...HostAppsSnapshotSchema.shape.rows.parse(rows)].sort(
      (left, right) => left.selector.localeCompare(right.selector),
    ),
    errors: mergedErrors,
  };
  return asValidatedHostAppsSnapshot(base) !== null
    ? markValidatedHostAppsSnapshot(next)
    : next;
}
