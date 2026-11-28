import type { ApplicationRuntimeSnapshot } from '../contract/application-snapshot-protocol.ts';
import {
  type ManagedApplicationRuntimePassport,
  ManagedApplicationRuntimePassportSchema,
  type ManagedApplicationRuntimeSnapshotState,
  ManagedApplicationRuntimeSnapshotStateSchema,
} from '../contract/managed-application-runtime.ts';

export function createManagedApplicationRuntimeSnapshotState(input: {
  passport: ManagedApplicationRuntimePassport;
  snapshot: ApplicationRuntimeSnapshot;
  reportedAt?: string;
}): ManagedApplicationRuntimeSnapshotState {
  const passport = ManagedApplicationRuntimePassportSchema.parse(input.passport);
  if (passport.declaration.stateExporter !== 'stitchkit-application-snapshot/v1') {
    throw new Error(
      'managed-application-runtime passport does not declare the StitchKit application snapshot exporter',
    );
  }
  return ManagedApplicationRuntimeSnapshotStateSchema.parse({
    schema: 'managed-application-runtime-snapshot-state/v1',
    identity: {
      ...passport.identity,
      targetId: passport.declaration.runtime.targetId,
    },
    applicationId: passport.declaration.applicationId,
    releaseSha: passport.releaseSha,
    declarationSha256: passport.declarationSha256,
    reportedAt: input.reportedAt ?? new Date().toISOString(),
    snapshot: input.snapshot,
  });
}
