import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import type { ApplicationActivationCoordinator } from '../managed-application/application-activation-context.ts';
import type { GenerationWireServiceDriver } from '../node/service/generation-driver.ts';
import type { ProcessActivationResult } from '../process/process-activation.ts';
import type { ReleaseProcessDecision } from '../process/process-binding.ts';
import type { Pm2PredecessorReplacementProbe } from '../supervisor/pm2-predecessor-replacement-contract.ts';
import { selectActivationDecision } from './activation-decision.ts';
import { assertPm2Activatable } from './pm2-activatable.ts';
import { activatePm2 } from './pm2-activation.ts';
import { retireStoppedPm2Candidates } from './pm2-candidate-retirement.ts';
import { isCanonicalPm2App, isStructurallyCanonical } from './pm2-definition.ts';
import { assertHealthyPm2 } from './pm2-health.ts';
import type { Pm2InitialAdoption } from './pm2-initial-contract.ts';
import { recoverInitialPm2 } from './pm2-initial-recovery.ts';
import { readApps, snapshots } from './pm2-inspection.ts';
import {
  admitPm2Maintenance,
  quiescePm2Maintenance,
} from './pm2-maintenance-quiescence.ts';
import { assertPm2MaintenanceQuiesced } from './pm2-maintenance-quiescence-read.ts';
import { observeUndeclaredPm2Environment } from './pm2-undeclared-environment.ts';

export interface Pm2SupervisorConfig {
  applicationLifecycle?: ApplicationActivationCoordinator;
  initialAdoption?: Pm2InitialAdoption;
  predecessorReplacementProbe?: Pm2PredecessorReplacementProbe;
  /** An explicitly owned node adapter for an embedded node or isolated fixture. */
  wireServiceDriver?: GenerationWireServiceDriver;
  targetBindingHandoff?: (
    context: ReleaseProcessContext,
    input: ReleaseProcessActivationInput,
  ) => Promise<ProcessActivationResult>;
}

export function createPm2Supervisor(
  config: Pm2SupervisorConfig = {},
): ReleaseProcessSupervisor {
  return {
    id: 'pm2',
    admitMaintenance: admitPm2Maintenance,
    quiesceMaintenance: (context, input) =>
      quiescePm2Maintenance(
        context,
        input,
        config.applicationLifecycle,
        config.wireServiceDriver,
      ),
    assertMaintenanceQuiesced: assertPm2MaintenanceQuiesced,
    recoverInitial: (context) => recoverInitialPm2(context, config.wireServiceDriver),
    capabilities: {
      targetBindingHandoff: config.targetBindingHandoff !== undefined,
    },
    async inspect(context) {
      return snapshots(context, await readApps(context.project));
    },
    async plan(context, input) {
      const apps = await readApps(context.project);
      const appByName = new Map(apps.map((app) => [app.name, app]));
      const selected = new Set(input.selectedProcesses);
      const decisions: Record<string, ReleaseProcessDecision> = {};
      for (const process of getReleaseProcesses(context.project).filter(
        (one) => input.bindings[one.name] !== undefined,
      )) {
        const app = appByName.get(process.name);
        const binding = input.bindings[process.name];
        if (!binding) throw new Error(`Process binding is missing: ${process.name}`);
        if (!selected.has(process.name)) {
          decisions[process.name] = { action: 'skip', reason: 'unselected' };
          continue;
        }
        decisions[process.name] = selectActivationDecision({
          sameRelease: input.sameRelease,
          previouslyVerified: input.previouslyVerified,
          registered: app !== undefined,
          healthy: app?.pm2_env.status === 'online' && app.pid > 0,
          structurallyCanonical: app ? isStructurallyCanonical(context, app) : false,
          targetCanonical: app ? isCanonicalPm2App(context, app, binding) : false,
        });
      }
      return decisions;
    },
    activate: (context, input) => activatePm2(context, input, config),
    assertHealthy: (context, input) =>
      assertHealthyPm2(context, input, config.wireServiceDriver),
    observeUndeclaredEnvironment: observeUndeclaredPm2Environment,
    assertActivatable: assertPm2Activatable,
    retireStoppedCandidates: retireStoppedPm2Candidates,
  };
}
