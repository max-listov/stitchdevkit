import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
  ReleaseRouteUpstreams,
} from '../contract/adapters.ts';
import type { ReleaseProject, RepositoryReleaseProject } from '../contract/project.ts';
import type { SystemdScheduleBinding } from '../contract/systemd-schedule.ts';
import type { TrafficSwitchingExplanation } from '../contract/traffic-switching.ts';
import type { NodeTrafficAnswer } from '../deployment/deployment-traffic.ts';
import type { ProcessActivationResult } from '../process/process-activation.ts';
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
import type { DisruptiveSwitchPause } from './systemd-switch-pause-session.ts';

/** Internal handoff wiring used by `createSystemdSupervisor` to route systemd roles through the traffic switch. */
export type SystemdTargetBindingHandoff = ((
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  runtime: SystemdRuntime,
) => Promise<ProcessActivationResult>) & {
  /**
   * Whether the node runs the handoff's dual-slot roles behind a traffic switch, so each port is
   * placed with a standby port beside it; asked of the node, not of the repository.
   */
  readonly standbyPorts?: (
    project?: ReleaseProject,
    runtime?: SystemdRuntime,
  ) => Promise<boolean>;
  /** Where the front proxy sends the routes this handoff moves; null when the node has no switch. */
  readonly routeUpstreams?: (
    context: ReleaseProcessContext,
    runtime: SystemdRuntime,
  ) => Promise<ReleaseRouteUpstreams | null>;
  /**
   * Pause hook for a disruptive activation whose mutated single-instance roles are already served
   * behind an answering switch; null when no mutated single-instance role is behind the switch.
   */
  readonly prepareDisruptivePause?: (
    context: ReleaseProcessContext,
    input: Pick<ReleaseProcessActivationInput, 'actions'>,
    runtime: SystemdRuntime,
  ) => Promise<DisruptiveSwitchPause | null>;
  /**
   * What the release will be refused for, asked before it moves `current` or touches a process,
   * whatever its strategy: a release that cannot overlap is refused while nothing has changed, and so
   * is one that restarts its processes and would then find it cannot put its routes where they go.
   */
  readonly preflight?: (
    context: ReleaseProcessContext,
    input: Pick<ReleaseProcessActivationInput, 'actions' | 'targetBindingStrategy'>,
    runtime: SystemdRuntime,
  ) => Promise<void>;
  /** Why a zero-downtime release restarts its processes once (`ReleaseProcessSupervisor.routesBypassSwitch`). */
  readonly routesBypassSwitch?: (
    context: ReleaseProcessContext,
    runtime: SystemdRuntime,
  ) => Promise<string | null>;
  /**
   * What the next release of `project` will do with its routes' traffic (`explain`), from what the
   * project declares and, under `explain --node`, what its node answered.
   */
  readonly explain?: (
    project: RepositoryReleaseProject,
    runtime: SystemdRuntime,
    node?: NodeTrafficAnswer,
  ) => Promise<TrafficSwitchingExplanation>;
};

/** The units a systemd supervisor manages and the driver it manages them with. */
export interface SystemdRuntime {
  readonly processes: Readonly<Record<string, SystemdProcessBinding>>;
  /** The scheduled roles, which are not processes (`adapters/systemd-schedules.ts`). */
  readonly schedules: Readonly<Record<string, SystemdScheduleBinding>>;
  readonly driver: SystemdSupervisorDriver;
  readonly stabilityWindowMs: number;
  readonly pollIntervalMs: number;
  readonly targetBindingHandoff?: SystemdTargetBindingHandoff;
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
