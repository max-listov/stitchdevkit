import { createManagedFileBoundary } from 'stitchkit/files';
import { canonicalDigest, canonicalJson } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  type ReleaseVerification,
  ReleaseVerificationSchema,
} from '../engine/evidence-schema.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../engine/layout.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { readAuthenticatedPm2PredecessorBinding } from './pm2-predecessor-binding.ts';
import {
  Pm2StopPolicyRetirementContentSchema,
  Pm2StopPolicyRetirementSchema,
} from './pm2-stop-policy-retirement-contract.ts';
import {
  pm2StopPolicyRetirementScope,
  readPm2StopPolicyRetirement,
  writePm2StopPolicyRetirement,
} from './pm2-stop-policy-retirement-store.ts';

/**
 * Called only after protected/public verification and durable report publication. The report is
 * the one taken at activation or the one a database maintenance recovery takes of the same
 * activated release: either proves the successor serves under its own policy.
 */
export async function retireVerifiedPm2StopPolicyAdoptions(input: {
  options: ReleaseOptions;
  report: ReleaseVerification;
}): Promise<void> {
  const { options, report } = input;
  const adoptions =
    options.project.processActivation.predecessorStopPolicyAdoptions ?? [];
  if (
    adoptions.length === 0 ||
    options.project.processSupervisor.id !== 'pm2' ||
    options.processMode !== 'supervisor' ||
    !['auto', 'deploy', 'bootstrap', 'verify'].includes(options.command) ||
    Object.values(report.capabilities).includes('not-checked')
  )
    return;
  const activation = report.processActivation;
  if (
    activation?.observation !== 'complete' ||
    activation.progress?.activationCompleted !== true ||
    activation.progress.predecessorStop !== 'attempted' ||
    activation.progress.candidateStart !== 'observed' ||
    activation.progress.currentSwitch !== 'completed' ||
    activation.servingGeneration === 'previous' ||
    activation.servingGeneration === 'unknown'
  )
    return;
  const layout = createReleaseLayout(options);
  const context: ReleaseProcessContext = {
    project: options.project,
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    stateRoot: layout.stateRoot,
    currentLink: layout.currentLink,
  };
  const boundary = await createManagedFileBoundary({
    root: layout.stateRoot,
    maxReadBytes: 16 * 1024 * 1024,
  });
  const source = await boundary.read(options.project.verificationReportFile, {
    rejectSymlinks: true,
    singleLink: true,
    stable: true,
  });
  const persistedReport = ReleaseVerificationSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source.bytes)),
  );
  if (
    report.sha !== options.sha ||
    canonicalJson(persistedReport) !== canonicalJson(report)
  )
    throw new Error('pm2-stop-policy-retirement-verification-unproven');
  for (const adoption of adoptions) {
    if (await readPm2StopPolicyRetirement(context, adoption)) continue;
    const before = activation.before[adoption.processName];
    const predecessorBinding = activation.predecessorBindings?.[adoption.processName];
    const after = activation.after[adoption.processName];
    const successorBinding = activation.bindings[adoption.processName];
    const oldGeneration = before?.runtimeGeneration;
    const newGeneration = after?.runtimeGeneration;
    const stops = activation.operations
      .filter((operation) => operation.id === 'delete')
      .flatMap((operation) => operation.stops ?? [])
      .filter((stop) => stop.name === adoption.processName);
    const [stop] = stops;
    if (
      !before ||
      !predecessorBinding ||
      !after ||
      !successorBinding ||
      !oldGeneration ||
      !newGeneration?.process.stopExitPolicy ||
      !(adoption.adoptedRuntimeStatePaths ?? []).every((entry) =>
        newGeneration.process.runtimeStatePaths.includes(entry),
      ) ||
      oldGeneration.sha !== adoption.sha ||
      oldGeneration.digest !== adoption.generationDigest ||
      activation.actions[adoption.processName] !== 'reconcile' ||
      !activation.selectedProcesses.includes(adoption.processName) ||
      stops.length !== 1 ||
      !stop ||
      stop.policy?.source !== 'predecessor-adoption' ||
      stop.status !== 'clean'
    )
      continue;
    const authenticatedOld = await readAuthenticatedPm2PredecessorBinding(
      adoption.processName,
      oldGeneration,
      adoption.adoptedRuntimeStatePaths?.length
        ? { adoptedRuntimeStatePaths: adoption.adoptedRuntimeStatePaths }
        : undefined,
    );
    const authenticatedNew = await readAuthenticatedPm2PredecessorBinding(
      adoption.processName,
      newGeneration,
    );
    if (
      canonicalJson(authenticatedOld) !== canonicalJson(predecessorBinding) ||
      canonicalJson(authenticatedNew) !== canonicalJson(successorBinding)
    )
      throw new Error(
        `pm2-stop-policy-retirement-binding-unproven: ${adoption.processName}`,
      );
    const serving = (await options.project.processSupervisor.inspect(context))[
      adoption.processName
    ];
    if ((await getActiveReleaseSha(layout)) !== report.sha)
      throw new Error(
        `pm2-stop-policy-retirement-serving-unproven: ${adoption.processName}`,
      );
    /*
     * A recovery verifies long after the activation, and the supervisor may have restarted the
     * successor since: the activation evidence then no longer describes the serving instance, so
     * the adoption stays declared and its owner removes it.
     */
    if (
      canonicalJson(serving) !== canonicalJson(after) &&
      report.logWindow === 'verification'
    ) {
      console.log(
        `→ stop policy adoption of ${adoption.processName} stays declared: the serving instance is not the activated one; remove the adoption from the declaration`,
      );
      continue;
    }
    if (canonicalJson(serving) !== canonicalJson(after))
      throw new Error(
        `pm2-stop-policy-retirement-serving-unproven: ${adoption.processName}`,
      );
    const scope = pm2StopPolicyRetirementScope(context, adoption);
    const content = Pm2StopPolicyRetirementContentSchema.parse({
      schema: 'pm2-stop-policy-adoption-retirement/v1',
      scope,
      scopeDigest: canonicalDigest(scope),
      predecessor: { snapshot: before, binding: predecessorBinding, stop },
      successor: { snapshot: after, binding: successorBinding },
      verification: {
        boundary: 'runtime-and-public-verification',
        command: options.command,
        report,
        reportDigest: canonicalDigest(report),
      },
      serving: {
        currentSha: report.sha,
        observedAt: new Date().toISOString(),
        snapshot: serving,
      },
    });
    const receipt = Pm2StopPolicyRetirementSchema.parse({
      ...content,
      digest: canonicalDigest(content),
    });
    await writePm2StopPolicyRetirement(context, receipt);
  }
}
