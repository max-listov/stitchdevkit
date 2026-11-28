import {
  type ManagedApplicationRuntimePassport,
  ManagedApplicationRuntimePassportSchema,
  ManagedApplicationRuntimeServerStateSchema,
  type ManagedApplicationRuntimeShutdownStatus,
} from '../../src/contract/managed-application-runtime.ts';

/** The state an application exports about its own runtime, as the engine's tests read it. */
export function createManagedApplicationRuntimeServerState(input: {
  passport: ManagedApplicationRuntimePassport;
  reportedAt?: string;
  readiness?: 'ready' | 'not-ready';
  shutdownStatus?: ManagedApplicationRuntimeShutdownStatus;
}) {
  const passport = ManagedApplicationRuntimePassportSchema.parse(input.passport);
  return ManagedApplicationRuntimeServerStateSchema.parse({
    schema: 'managed-application-runtime-server-state/v1',
    identity: {
      ...passport.identity,
      targetId: passport.declaration.runtime.targetId,
    },
    applicationId: passport.declaration.applicationId,
    releaseSha: passport.releaseSha,
    declarationSha256: passport.declarationSha256,
    reportedAt: input.reportedAt ?? new Date().toISOString(),
    readiness: input.readiness ?? 'unknown',
    lifecycle: input.shutdownStatus
      ? { status: 'observed', value: input.shutdownStatus }
      : {
          status: 'unknown',
          reason: passport.declaration.stateExporter ? 'unavailable' : 'not-exported',
        },
  });
}
