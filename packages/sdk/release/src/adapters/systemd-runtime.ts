import type {
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../process/process-binding.ts';
import type {
  SystemdProcessBinding,
  SystemdSupervisorDriver,
} from './systemd-host-driver.ts';
import {
  assertCanonicalSnapshot,
  assertExactBindingSnapshot,
} from './systemd-observation.ts';

/** The units a systemd supervisor manages and the driver it manages them with. */
export interface SystemdRuntime {
  readonly processes: Readonly<Record<string, SystemdProcessBinding>>;
  readonly driver: SystemdSupervisorDriver;
  readonly stabilityWindowMs: number;
  readonly pollIntervalMs: number;
}

/**
 * A snapshot is held to the exact binding when the candidate declares an environment or a
 * supervisor definition, and to the canonical one otherwise. The exact check settles the
 * snapshot it returns; the canonical one leaves it as it was.
 */
export function assertBoundSnapshot(
  name: string,
  snapshot: ReleaseProcessSnapshot | undefined,
  binding: ReleaseProcessBinding,
): ReleaseProcessSnapshot | undefined {
  if (binding.releaseEnvironment || binding.supervisorDefinitionSha256)
    return assertExactBindingSnapshot(name, snapshot, binding);
  assertCanonicalSnapshot(name, snapshot, binding);
  return snapshot;
}
