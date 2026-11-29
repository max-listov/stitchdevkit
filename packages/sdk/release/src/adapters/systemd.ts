import type { ReleaseProcessSupervisor } from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { readPriorReleaseEnvironmentPrefix } from '../contract/release-environment-prefix.ts';
import type { ReleaseProcessDecision } from '../process/process-binding.ts';
import { managedLogNamespace } from '../supervisor/systemd-boot-binding.ts';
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
import type { SystemdRuntime } from './systemd-runtime.ts';
import { SystemdUnitSchema } from './systemd-unit-name.ts';

function defaultDriver(): SystemdSupervisorDriver {
  return createSystemdHostDriver();
}

export function createSystemdSupervisor(config: {
  processes: Record<string, SystemdProcessBinding>;
  driver?: SystemdSupervisorDriver;
  stabilityWindowMs?: number;
  pollIntervalMs?: number;
}): ReleaseProcessSupervisor {
  const units = new Set<string>();
  const processes = Object.fromEntries(
    Object.entries(config.processes).map(([name, binding]) => {
      if (!name) throw new Error('systemd process binding name cannot be empty');
      const unit = SystemdUnitSchema.parse(binding.unit);
      if (units.has(unit)) throw new Error(`systemd unit must be bound once: ${unit}`);
      units.add(unit);
      const boot = binding.boot
        ? SystemdManagedBootBindingSchema.parse(binding.boot)
        : undefined;
      return [name, { unit, ...(boot ? { boot } : {}) }];
    }),
  );
  const driver = config.driver ?? defaultDriver();
  const stabilityWindowMs = config.stabilityWindowMs ?? 1_000;
  const pollIntervalMs = config.pollIntervalMs ?? 250;
  const runtime: SystemdRuntime = {
    processes,
    driver,
    stabilityWindowMs,
    pollIntervalMs,
  };

  return {
    id: 'systemd',
    runtimeBindings: { kind: 'systemd', processes },
    capabilities: { targetBindingHandoff: false },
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
    async readRuntimeLogSince(_context, processName, cursor) {
      const binding = processes[processName];
      if (!binding?.boot?.logLifecycle || !driver.readJournalSince) {
        throw new Error(`Managed journal lifecycle is unavailable: ${processName}`);
      }
      return await driver.readJournalSince(
        binding.unit,
        managedLogNamespace(binding.unit),
        cursor,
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
        const canonicalPrefix =
          value?.releaseEnvironment === undefined ||
          readPriorReleaseEnvironmentPrefix(value.releaseEnvironment) === null;
        decisions[name] = selectActivationDecision({
          sameRelease: input.sameRelease,
          previouslyVerified: input.previouslyVerified,
          registered: observation.loadState === 'loaded',
          healthy: observation.state === 'active' && value?.status === 'online',
          structurallyCanonical: value?.definitionCanonical === true && canonicalPrefix,
          targetCanonical:
            canonicalPrefix &&
            value?.releaseSha === binding.sha &&
            value.releaseRoot === binding.releaseRoot,
        });
      }
      return decisions;
    },
    activate: (context, input) => activateSystemd(runtime, context, input),
    assertHealthy: (context, input) => assertSystemdHealthy(runtime, context, input),
  };
}
