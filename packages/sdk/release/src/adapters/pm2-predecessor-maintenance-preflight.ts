import { canonicalJson } from '../../../src/index.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { validateRehearsalReceipt } from '../engine/rehearsal-receipt.ts';
import { releaseProcessContextFor } from '../engine/release-process-context.ts';
import { readPm2MonitorRows } from '../host-apps/pm2/pm2-rpc-read.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import {
  hasProvenPm2BootDefinition,
  isEngineBoundPm2App,
  parseManagedPm2Apps,
} from './pm2-definition.ts';
import { snapshots } from './pm2-inspection.ts';
import { maintenanceInstance, readPm2ManagerIdentity } from './pm2-manager-identity.ts';
import type { Pm2PredecessorMaintenanceRequest } from './pm2-predecessor-maintenance-contract.ts';
import { maintenanceSupport } from './pm2-predecessor-maintenance-support.ts';
import { capturePm2PredecessorResources } from './pm2-predecessor-resources.ts';
import { requiredPm2StopTimeoutMs } from './pm2-predecessor-stop-timeout.ts';
import { parsePm2StopRow, stopInstanceDigest } from './pm2-stop-instance.ts';
import { readAuthenticatedPm2PredecessorForContext } from './pm2-stop-policy.ts';

export async function maintenanceScope() {
  const identity = await readPm2ManagerIdentity();
  return { ...identity, ...(await maintenanceSupport(identity)) };
}

export async function assertMaintenanceScope(
  expected: Pm2PredecessorMaintenanceRequest['scope'],
) {
  const current = await maintenanceScope();
  if (canonicalJson(current) !== canonicalJson(expected))
    throw new Error('pm2-maintenance-scope-changed');
}

export async function maintenanceRows(
  options: ReleaseOptions,
  scope: Pm2PredecessorMaintenanceRequest['scope'],
) {
  await assertMaintenanceScope(scope);
  const rows = await readPm2MonitorRows(scope);
  await assertMaintenanceScope(scope);
  return parseManagedPm2Apps(options.project, rows);
}

/** A real rehearsed candidate, including its bytes and gate chain, must exist before maintenance. */
export async function maintenanceCandidate(options: ReleaseOptions) {
  if (
    options.command !== 'deploy' ||
    options.project.processSupervisor.id !== 'pm2' ||
    options.project.processActivation.targetBindingStrategy !== 'disruptive'
  )
    throw new Error('pm2-maintenance-requires-disruptive-deploy');
  return validateRehearsalReceipt(options);
}

export async function maintenancePredecessors(
  options: ReleaseOptions,
  scope: Pm2PredecessorMaintenanceRequest['scope'],
  names: readonly string[],
) {
  const candidate = await maintenanceCandidate(options);
  const context = releaseProcessContextFor(options);
  const apps = await maintenanceRows(options, scope);
  const observed = await snapshots(context, apps);
  const rows = [];
  for (const name of names) {
    const app = apps.find((one) => one.name === name);
    const before = observed[name];
    const generation = before?.runtimeGeneration;
    const successor = candidate.runtimeGenerations?.[name];
    if (
      !app ||
      !isEngineBoundPm2App(app) ||
      !before ||
      !generation ||
      !successor ||
      !candidate.plan.processes.includes(name) ||
      generation.sha === options.sha ||
      generation.stateRoot !== context.stateRoot ||
      generation.process.name !== name ||
      app.pid <= 0 ||
      app.pm2_env.status !== 'online'
    )
      throw new Error(`pm2-maintenance-predecessor-unproven: ${name}`);
    const binding = await readAuthenticatedPm2PredecessorForContext(
      context,
      name,
      generation,
    );
    // Maintenance authenticates every boot field. Only the absent/short stop window is being replaced.
    const normalized = {
      ...app,
      pm2_env: { ...app.pm2_env, kill_timeout: generation.process.stopTimeoutMs },
    };
    if (!hasProvenPm2BootDefinition(context, normalized, binding))
      throw new Error(`pm2-maintenance-definition-drift: ${name}`);
    const row = parsePm2StopRow(app);
    const declaredTimeoutMs = requiredPm2StopTimeoutMs(
      'activation',
      generation.process,
      successor.process,
    );
    if (declaredTimeoutMs === undefined)
      throw new Error(`pm2-maintenance-stop-window-not-declared: ${name}`);
    const requiredTimeoutMs = Math.max(declaredTimeoutMs, row.pm2_env.kill_timeout ?? 0);
    rows.push({
      name,
      pid: row.pid,
      pmId: row.pm_id,
      sha: generation.sha,
      generationDigest: generation.digest,
      instanceDigest: stopInstanceDigest(row),
      instance: await maintenanceInstance(row.pid),
      resources: await capturePm2PredecessorResources(row.pid),
      requiredTimeoutMs,
    });
  }
  // Validate the complete dependency selection before any command can restart a row.
  const processes = getReleaseProcesses(options.project).map((one) => ({
    name: one.name,
    dependsOn: [
      ...new Set([
        ...(one.dependsOn ?? []),
        ...(observed[one.name]?.runtimeGeneration?.process.dependsOn ?? []),
      ]),
    ],
  }));
  const waves = processStopWaves(
    processes,
    new Set(names),
    new Set(apps.map((row) => row.name)),
  );
  return { rows, apps, waves, context };
}
