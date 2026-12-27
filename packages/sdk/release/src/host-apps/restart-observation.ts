import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { type HostAppRow, HostAppRowSchema, type HostAppsSnapshot } from './contract.ts';
import { HostAppProcessInstanceSchema } from './process-instance.ts';

export const HostAppsRestartObservationSchema = z.strictObject({
  selector: z.string().min(1),
  catalogRevision: z.number().int().nonnegative(),
  revisionSha256: Sha256HexSchema,
  releaseSha: HostAppRowSchema.shape.releaseSha,
  binding: HostAppRowSchema.shape.binding,
  instance: HostAppProcessInstanceSchema,
});
export type HostAppsRestartObservation = z.infer<typeof HostAppsRestartObservationSchema>;

export function observeHostAppsRestart(
  snapshot: HostAppsSnapshot,
  row: HostAppRow,
): HostAppsRestartObservation | null {
  if (!row.instance) return null;
  return HostAppsRestartObservationSchema.parse({
    selector: row.selector,
    catalogRevision: snapshot.catalogRevision,
    revisionSha256: snapshot.revisionSha256,
    releaseSha: row.releaseSha,
    binding: row.binding,
    instance: row.instance,
  });
}

export function matchesHostAppsRestartObservation(
  expected: HostAppsRestartObservation,
  snapshot: Pick<HostAppsSnapshot, 'catalogRevision' | 'revisionSha256'>,
  row: HostAppRow,
): boolean {
  return (
    expected.catalogRevision === snapshot.catalogRevision &&
    expected.revisionSha256 === snapshot.revisionSha256 &&
    matchesHostAppsRestartBinding(expected, row) &&
    canonicalJson(expected.instance) === canonicalJson(row.instance ?? null)
  );
}

function matchesHostAppsRestartBinding(
  expected: Pick<HostAppsRestartObservation, 'selector' | 'releaseSha' | 'binding'>,
  row: HostAppRow,
): boolean {
  return (
    expected.selector === row.selector &&
    expected.releaseSha === row.releaseSha &&
    canonicalJson(expected.binding ?? null) === canonicalJson(row.binding ?? null)
  );
}
