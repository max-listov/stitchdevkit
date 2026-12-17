import type {
  ReleaseProcessSupervisor,
  SystemdProcessBindingInput,
} from '../contract/adapters.ts';
import { ServiceUnitSchema } from '../contract/primitives.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import {
  isReservedStandbyName,
  STANDBY_BINDING_SUFFIX,
  STANDBY_UNIT_SUFFIX,
} from '../contract/reserved-names.ts';
import {
  type SystemdScheduleBinding,
  type SystemdScheduleBindingInput,
  SystemdScheduleBindingSchema,
  systemdTimerOf,
} from '../contract/systemd-schedule.ts';
import type { ReleaseProcessDecision } from '../process/process-binding.ts';
import { managedLogNamespace } from '../supervisor/systemd-boot-binding.ts';
import { standbySystemdUnit } from '../supervisor/systemd-standby-names.ts';
import { selectActivationDecision } from './activation-decision.ts';
import { activateSystemd } from './systemd-activation.ts';
import { assertSystemdHealthy } from './systemd-health.ts';
import {
  createSystemdHostDriver,
  SystemdManagedBootBindingSchema,
  type SystemdProcessBinding,
  type SystemdSupervisorDriver,
} from './systemd-host-driver.ts';
import { observeAll } from './systemd-observation.ts';
import { recoverInitialSystemdUnits } from './systemd-recovery.ts';
import type { SystemdRuntime, SystemdTargetBindingHandoff } from './systemd-runtime.ts';
import { createSwitchTargetBindingHandoff } from './systemd-switch-handoff.ts';

export interface SystemdSupervisorConfig {
  processes: Record<string, SystemdProcessBindingInput>;
  /** Roles systemd starts on a schedule, by name; none by default. */
  schedules?: Record<string, SystemdScheduleBindingInput>;
  driver?: SystemdSupervisorDriver;
  stabilityWindowMs?: number;
  pollIntervalMs?: number;
}

/**
 * A role whose unit or name is in the standby namespace would be overwritten by the standby of
 * another role at the first release through the traffic switch, so it is refused by name.
 */
function refuseStandbyName(name: string, unit: string): void {
  for (const declared of [name, unit])
    if (isReservedStandbyName(declared))
      throw new Error(
        `systemd-role-name-reserved: ${declared} ends with ${declared.endsWith('.service') ? STANDBY_UNIT_SUFFIX : STANDBY_BINDING_SUFFIX}, the name the standby instance of another role takes behind the traffic switch; rename the role`,
      );
}

function defaultDriver(): SystemdSupervisorDriver {
  return createSystemdHostDriver();
}

/**
 * Create a systemd process supervisor with automatic traffic-switch wiring for every routed role.
 */
export function createSystemdSupervisor(
  config: SystemdSupervisorConfig,
): ReleaseProcessSupervisor {
  return createSystemdSupervisorWithHandoff(
    config,
    createSwitchTargetBindingHandoff().handoff,
  );
}

/**
 * Internal factory used by tests to inject a custom or in-memory handoff (or `null` to exercise
 * the no-handoff defensive guard). Not part of the public adapter surface.
 */
export function createSystemdSupervisorWithHandoff(
  config: SystemdSupervisorConfig,
  handoff: SystemdTargetBindingHandoff | null,
): ReleaseProcessSupervisor {
  const units = new Set<string>();
  const processes: Record<string, SystemdProcessBinding> = Object.fromEntries(
    Object.entries(config.processes).map(([name, binding]) => {
      if (!name) throw new Error('systemd process binding name cannot be empty');
      const unit = ServiceUnitSchema.parse(binding.unit);
      refuseStandbyName(name, unit);
      if (units.has(unit)) throw new Error(`systemd unit must be bound once: ${unit}`);
      units.add(unit);
      const boot = binding.boot
        ? SystemdManagedBootBindingSchema.parse(binding.boot)
        : undefined;
      return [name, { unit, ...(boot ? { boot } : {}) }];
    }),
  );
  const schedules: Record<string, SystemdScheduleBinding> = {};
  for (const [name, input] of Object.entries(config.schedules ?? {})) {
    if (processes[name])
      throw new Error(`systemd role is both a process and a schedule: ${name}`);
    const binding = SystemdScheduleBindingSchema.parse(input);
    refuseStandbyName(name, binding.unit);
    for (const unit of [binding.unit, systemdTimerOf(binding.unit)]) {
      if (units.has(unit)) throw new Error(`systemd unit must be bound once: ${unit}`);
      units.add(unit);
    }
    schedules[name] = binding;
  }
  const driver = config.driver ?? defaultDriver();
  const stabilityWindowMs = config.stabilityWindowMs ?? 1_000;
  const pollIntervalMs = config.pollIntervalMs ?? 250;
  const runtime: SystemdRuntime = {
    processes,
    schedules,
    driver,
    stabilityWindowMs,
    pollIntervalMs,
    ...(handoff ? { targetBindingHandoff: handoff } : {}),
  };

  /* The units this supervisor writes (boot-bound processes, schedules) load the private file. */
  const writesUnits =
    Object.values(processes).some((binding) => binding.boot !== undefined) ||
    Object.keys(schedules).length > 0;
  const managesDeploymentAccess =
    writesUnits &&
    driver.deploymentGroup !== undefined &&
    driver.adoptDeploymentAccess !== undefined;
  const readEnvironmentFile = writesUnits
    ? driver.readEnvironmentFile?.bind(driver)
    : undefined;

  return {
    id: 'systemd',
    runtimeBindings: {
      kind: 'systemd',
      processes,
      ...(Object.keys(schedules).length > 0 ? { schedules } : {}),
    },
    capabilities: { targetBindingHandoff: handoff !== null },
    ...(readEnvironmentFile ? { readEnvironmentFile } : {}),
    ...(managesDeploymentAccess && driver.preflightDeploymentAccess
      ? {
          async preflightAccess() {
            await driver.preflightDeploymentAccess?.();
          },
        }
      : {}),
    ...(handoff?.standbyPorts
      ? {
          async placesStandbyPorts(project) {
            return (await handoff.standbyPorts?.(project, runtime)) === true;
          },
        }
      : {}),
    ...(handoff?.routeUpstreams
      ? {
          async routeUpstreams(context) {
            return (await handoff.routeUpstreams?.(context, runtime)) ?? null;
          },
        }
      : {}),
    ...(handoff?.explain
      ? {
          async explainTrafficSwitching(project, node) {
            const explain = handoff.explain;
            if (!explain) throw new Error('systemd handoff explains no traffic');
            return explain(project, runtime, node);
          },
        }
      : {}),
    ...(handoff?.preflight
      ? {
          async preflightTargetBindingHandoff(context, input) {
            await handoff.preflight?.(context, input, runtime);
          },
        }
      : {}),
    ...(handoff?.routesBypassSwitch
      ? {
          async routesBypassSwitch(context) {
            return (await handoff.routesBypassSwitch?.(context, runtime)) ?? null;
          },
        }
      : {}),
    async captureRuntimeLogCursor(_context, processName) {
      const binding = processes[processName];
      if (!binding?.boot?.logLifecycle || !driver.captureJournalCursor) {
        throw new Error(`Managed journal lifecycle is unavailable: ${processName}`);
      }
      return await driver.captureJournalCursor(
        binding.unit,
        managedLogNamespace(binding.unit),
      );
    },
    async scanRuntimeLogSince(_context, processName, cursor, visit, options) {
      const binding = processes[processName];
      if (!binding?.boot?.logLifecycle || !driver.scanJournalSince) {
        throw new Error(`Managed journal lifecycle is unavailable: ${processName}`);
      }
      const unit =
        options?.slot === 'standby' ? standbySystemdUnit(binding.unit) : binding.unit;
      await driver.scanJournalSince(
        unit,
        managedLogNamespace(binding.unit),
        cursor,
        visit,
      );
    },
    async inspect(context) {
      return (await observeAll(context, processes, driver)).snapshots;
    },
    async plan(context, input) {
      const current = await observeAll(context, processes, driver);
      const selected = new Set(input.selectedProcesses);
      const decisions: Record<string, ReleaseProcessDecision> = {};
      for (const process of getReleaseProcesses(context.project).filter(
        (one) => input.bindings[one.name] !== undefined,
      )) {
        const name = process.name;
        const observation = current.observations[name];
        const value = current.snapshots[name];
        const binding = input.bindings[name];
        if (!observation || !binding)
          throw new Error(`Systemd process binding is missing: ${name}`);
        if (!selected.has(name)) {
          decisions[name] = { action: 'skip', reason: 'unselected' };
          continue;
        }
        decisions[name] = selectActivationDecision({
          sameRelease: input.sameRelease,
          previouslyVerified: input.previouslyVerified,
          registered: observation.loadState === 'loaded',
          healthy: observation.state === 'active' && value?.status === 'online',
          structurallyCanonical: value?.definitionCanonical === true,
          targetCanonical:
            value?.releaseSha === binding.sha &&
            value.releaseRoot === binding.releaseRoot,
        });
      }
      return decisions;
    },
    recoverInitial: (context) => recoverInitialSystemdUnits(runtime, context),
    activate: (context, input) => activateSystemd(runtime, context, input),
    assertHealthy: (context, input) => assertSystemdHealthy(runtime, context, input),
  };
}
