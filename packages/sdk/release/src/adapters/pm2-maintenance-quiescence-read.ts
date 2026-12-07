import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { permitsStopExit } from '../contract/stop-exit-policy.ts';
import { hashOutputTrees } from '../engine/candidate.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import {
  type Pm2MaintenanceQuiescence,
  Pm2MaintenanceQuiescenceSchema,
} from '../supervisor/pm2-maintenance-quiescence-contract.ts';
import { readApps, snapshots } from './pm2-inspection.ts';
import { assertPm2ManagerIdentity } from './pm2-manager-identity.ts';
import { assertPm2PredecessorResourcesStillReleased } from './pm2-predecessor-resources.ts';
import { verifyPm2PredecessorStopTimeouts } from './pm2-predecessor-stop-timeout.ts';
import { pm2ResourceClosureOwner } from './pm2-resource-owner.ts';
import { parsePm2StopRow, stopInstanceDigest } from './pm2-stop-instance.ts';
import {
  readAuthenticatedPm2PredecessorForContext,
  resolvePm2StopPolicies,
} from './pm2-stop-policy.ts';

function assertQuiescenceContext(
  context: ReleaseProcessContext,
  input: Pm2MaintenanceQuiescence,
) {
  const proof = Pm2MaintenanceQuiescenceSchema.parse(input);
  if (
    proof.sha !== context.sha ||
    proof.projectId !== context.project.id ||
    canonicalJson(proof.deploymentIdentity) !==
      canonicalJson(resolveReleaseObservationIdentity(context.project)) ||
    proof.stateRoot !== context.stateRoot ||
    proof.currentLink !== context.currentLink ||
    proof.capabilityId !== context.project.database?.maintenance?.id ||
    canonicalJson(Object.keys(proof.entries).sort()) !==
      canonicalJson(
        [...(context.project.database?.maintenance?.processes ?? [])].sort(),
      ) ||
    canonicalJson(proof.activation) !== canonicalJson(context.activation ?? null)
  )
    throw new Error('pm2-maintenance-quiescence-scope-mismatch');
  return proof;
}

/** Used before SQL, again before activation, and immediately before each exact-row delete. */
export async function assertPm2QuiescedEntry(
  context: ReleaseProcessContext,
  input: Pm2MaintenanceQuiescence,
  name: string,
) {
  const proof = assertQuiescenceContext(context, input);
  await assertPm2ManagerIdentity(proof.scope);
  const entry = proof.entries[name];
  if (!entry) throw new Error(`pm2-maintenance-quiescence-entry-missing: ${name}`);
  const generation = entry.snapshot.runtimeGeneration;
  if (!generation)
    throw new Error(`pm2-maintenance-quiescence-generation-missing: ${name}`);
  const binding = await readAuthenticatedPm2PredecessorForContext(
    context,
    name,
    generation,
  );
  if (canonicalJson(binding) !== canonicalJson(entry.binding))
    throw new Error(`pm2-maintenance-quiescence-binding-changed: ${name}`);
  const policies = await resolvePm2StopPolicies({
    context,
    names: [name],
    snapshots: { [name]: entry.snapshot },
  });
  if (canonicalJson(policies[name] ?? null) !== canonicalJson(entry.stop.policy ?? null))
    throw new Error(`pm2-maintenance-quiescence-policy-changed: ${name}`);
  const apps = await readApps(context.project);
  const row = parsePm2StopRow(apps.find((app) => app.name === name));
  const observed = (await snapshots(context, apps))[name];
  if (
    row.pid !== 0 ||
    row.pm2_env.status !== 'stopped' ||
    stopInstanceDigest(row) !== stopInstanceDigest(entry.row) ||
    row.pm2_env.exit_code !== entry.stop.exitCode ||
    !observed?.definitionCanonical ||
    observed.runtimeGeneration?.digest !== generation.digest ||
    !permitsStopExit({
      policy: entry.stop.policy?.contract,
      journalCode: entry.stop.journalExitCode ?? -1,
      readbackCode: row.pm2_env.exit_code ?? null,
      journalSignal: entry.stop.signal ?? '',
    })
  )
    throw new Error(`pm2-maintenance-quiescence-readback-changed: ${name}`);
  await assertPm2PredecessorResourcesStillReleased(
    entry.resources,
    entry.released,
    pm2ResourceClosureOwner(context),
  );
  await assertPm2ManagerIdentity(proof.scope);
  return entry;
}

export async function assertPm2MaintenanceQuiesced(
  context: ReleaseProcessContext,
  input: Pm2MaintenanceQuiescence,
): Promise<void> {
  const proof = assertQuiescenceContext(context, input);
  for (const name of Object.keys(proof.entries))
    await assertPm2QuiescedEntry(context, proof, name);
  const apps = await readApps(context.project);
  const observed = await snapshots(context, apps);
  const remaining = proof.selectedProcesses.filter((name) => !proof.entries[name]);
  for (const name of remaining) {
    const row = apps.find((app) => app.name === name);
    if (!row) continue;
    const snapshot = observed[name];
    if (
      !snapshot?.definitionCanonical ||
      snapshot.pid <= 0 ||
      snapshot.status !== 'online' ||
      !snapshot.runtimeGeneration
    )
      throw new Error(`pm2-maintenance-predecessor-unproven: ${name}`);
    await readAuthenticatedPm2PredecessorForContext(
      context,
      name,
      snapshot.runtimeGeneration,
    );
  }
  await resolvePm2StopPolicies({ context, names: remaining, snapshots: observed });
  await verifyPm2PredecessorStopTimeouts({
    context,
    activation: {
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: proof.selectedProcesses,
      bindings: proof.candidateBindings,
      before: observed,
      actions: {},
      async switchCurrent() {
        throw new Error('Maintenance observation cannot switch current');
      },
    },
    names: remaining,
    apps,
    snapshots: observed,
    evidence: [],
  });
  processStopWaves(
    getReleaseProcesses(context.project).map((process) => ({
      name: process.name,
      dependsOn: [
        ...new Set([
          ...(process.dependsOn ?? []),
          ...(observed[process.name]?.runtimeGeneration?.process.dependsOn ?? []),
        ]),
      ],
    })),
    new Set(proof.selectedProcesses),
    new Set(apps.map((app) => app.name)),
  );
  for (const [name, binding] of Object.entries(proof.candidateBindings)) {
    const generation = binding.runtimeGeneration;
    if (
      !generation ||
      generation.sha !== context.sha ||
      generation.stateRoot !== context.stateRoot ||
      canonicalJson(
        await hashOutputTrees(binding.releaseRoot, generation.process.outputs, {
          project: context.project,
        }),
      ) !== canonicalJson(binding.outputs)
    )
      throw new Error(`pm2-maintenance-quiescence-candidate-changed: ${name}`);
  }
}
