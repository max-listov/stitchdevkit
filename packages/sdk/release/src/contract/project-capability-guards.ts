import type {
  ReleaseBuildInputProvider,
  ReleaseContentCapability,
  ReleaseProbe,
  ReleaseProcessSupervisor,
  ReleaseRuntimeAdapter,
} from './adapters.ts';
import type { ReleaseDatabaseCapability } from './database-adapters.ts';
import { ReleaseProbePhaseSchema } from './probe-phase.ts';

export function hasFunction(value: object, key: string): boolean {
  return typeof Reflect.get(value, key) === 'function';
}

export function isRuntimeAdapter(value: unknown): value is ReleaseRuntimeAdapter {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'id') === 'string' &&
    hasFunction(value, 'inspect') &&
    hasFunction(value, 'assertCurrent')
  );
}

export function isDatabaseCapability(value: unknown): value is ReleaseDatabaseCapability {
  if (typeof value !== 'object' || value === null) return false;
  const adapter = Reflect.get(value, 'adapter');
  const ordering = Reflect.get(value, 'ordering');
  const maintenance = Reflect.get(value, 'maintenance');
  const maintenanceValid =
    maintenance === undefined ||
    (typeof maintenance === 'object' &&
      maintenance !== null &&
      typeof Reflect.get(maintenance, 'id') === 'string' &&
      Array.isArray(Reflect.get(maintenance, 'processes')) &&
      hasFunction(maintenance, 'inspect') &&
      hasFunction(maintenance, 'enter') &&
      hasFunction(maintenance, 'quiesce') &&
      hasFunction(maintenance, 'backup') &&
      hasFunction(maintenance, 'verifyBackup') &&
      (Reflect.get(maintenance, 'verifyRecovery') === undefined ||
        hasFunction(maintenance, 'verifyRecovery')) &&
      (Reflect.get(maintenance, 'verifyUnchanged') === undefined ||
        hasFunction(maintenance, 'verifyUnchanged')) &&
      (Reflect.get(maintenance, 'verifyOperatorRecovery') === undefined ||
        hasFunction(maintenance, 'verifyOperatorRecovery')) &&
      hasFunction(maintenance, 'recoverBeforeMutation') &&
      hasFunction(maintenance, 'exit') &&
      (Reflect.get(maintenance, 'retainBackups') === undefined ||
        hasFunction(maintenance, 'retainBackups')));
  return (
    typeof adapter === 'object' &&
    adapter !== null &&
    typeof Reflect.get(adapter, 'id') === 'string' &&
    hasFunction(adapter, 'inspect') &&
    hasFunction(adapter, 'assertSafe') &&
    hasFunction(adapter, 'safetyPolicy') &&
    maintenanceValid &&
    (ordering === undefined ||
      ordering === 'build-before-migrate' ||
      ordering === 'migrate-before-build')
  );
}

export function isBuildInputProvider(value: unknown): value is ReleaseBuildInputProvider {
  const builds =
    typeof value === 'object' && value !== null ? Reflect.get(value, 'builds') : null;
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'id') === 'string' &&
    Array.isArray(Reflect.get(value, 'components')) &&
    (builds === undefined || Array.isArray(builds)) &&
    hasFunction(value, 'fingerprint')
  );
}

export function isContentCapability(value: unknown): value is ReleaseContentCapability {
  const buildInputProviderIds =
    typeof value === 'object' && value !== null
      ? Reflect.get(value, 'buildInputProviderIds')
      : null;
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'id') === 'string' &&
    Array.isArray(Reflect.get(value, 'components')) &&
    (buildInputProviderIds === undefined || Array.isArray(buildInputProviderIds)) &&
    Array.isArray(Reflect.get(value, 'overwriteScopes')) &&
    hasFunction(value, 'inspect') &&
    hasFunction(value, 'backup') &&
    hasFunction(value, 'apply')
  );
}

export function isReleaseProbe(value: unknown): value is ReleaseProbe {
  if (typeof value !== 'object' || value === null) return false;
  const availability = Reflect.get(value, 'availability');
  const availabilityValid =
    availability === undefined ||
    (typeof availability === 'object' &&
      availability !== null &&
      Array.isArray(Reflect.get(availability, 'environmentNames')) &&
      Reflect.get(availability, 'environmentNames').length > 0 &&
      Reflect.get(availability, 'environmentNames').every(
        (name: unknown) => typeof name === 'string' && name.length > 0,
      ) &&
      (Reflect.get(availability, 'requirement') === 'required' ||
        Reflect.get(availability, 'requirement') === 'optional') &&
      typeof Reflect.get(availability, 'remediation') === 'string' &&
      Reflect.get(availability, 'remediation').length > 0);
  const dependencies = Reflect.get(value, 'dependsOn');
  const dependenciesValid =
    dependencies === undefined ||
    (Array.isArray(dependencies) &&
      dependencies.every(
        (dependency: unknown) => typeof dependency === 'string' && dependency.length > 0,
      ));
  const retry = Reflect.get(value, 'retry');
  const retryValid =
    retry === undefined ||
    (typeof retry === 'object' &&
      retry !== null &&
      Number.isInteger(Reflect.get(retry, 'maxAttempts')) &&
      Number(Reflect.get(retry, 'maxAttempts')) >= 1 &&
      Number(Reflect.get(retry, 'maxAttempts')) <= 5 &&
      Array.isArray(Reflect.get(retry, 'backoffMs')) &&
      Reflect.get(retry, 'backoffMs').every(
        (delay: unknown) => Number.isInteger(delay) && Number(delay) >= 0,
      ) &&
      Reflect.get(retry, 'backoffMs').length ===
        Number(Reflect.get(retry, 'maxAttempts')) - 1 &&
      Reflect.get(retry, 'backoffMs').every(
        (delay: number, index: number, values: number[]) =>
          index === 0 || delay >= (values[index - 1] ?? 0),
      ) &&
      Number.isInteger(Reflect.get(retry, 'budgetMs')) &&
      Number(Reflect.get(retry, 'budgetMs')) >= 0 &&
      Reflect.get(retry, 'backoffMs').reduce(
        (sum: number, delay: number) => sum + delay,
        0,
      ) <= Number(Reflect.get(retry, 'budgetMs')));
  return (
    typeof Reflect.get(value, 'id') === 'string' &&
    ReleaseProbePhaseSchema.safeParse(Reflect.get(value, 'phase')).success &&
    availabilityValid &&
    dependenciesValid &&
    retryValid &&
    hasFunction(value, 'verify')
  );
}

export function isProcessSupervisor(value: unknown): value is ReleaseProcessSupervisor {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'id') === 'string' &&
    hasFunction(value, 'inspect') &&
    hasFunction(value, 'plan') &&
    hasFunction(value, 'activate') &&
    ((Reflect.get(value, 'quiesceMaintenance') === undefined &&
      Reflect.get(value, 'admitMaintenance') === undefined &&
      Reflect.get(value, 'assertMaintenanceQuiesced') === undefined) ||
      (hasFunction(value, 'admitMaintenance') &&
        hasFunction(value, 'quiesceMaintenance') &&
        hasFunction(value, 'assertMaintenanceQuiesced'))) &&
    hasFunction(value, 'assertHealthy')
  );
}
