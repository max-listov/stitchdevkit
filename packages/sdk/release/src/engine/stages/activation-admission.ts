import path from 'node:path';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import type { ReleaseActivationAttempt } from '../../managed-application/application-activation-attempt.ts';
import {
  assertExactKeys,
  type ProcessActivationEvidence,
} from '../../process/process-activation.ts';
import { readReleasePassportFacts } from '../../release/passport-read.ts';
import { verifyRuntimeGenerationLauncher } from '../../runtime/generation.ts';
import {
  assertProductionRuntimeManifestForActivation,
  assertSupportedManifestTargetKinds,
  readProductionRuntimeManifestSource,
} from '../../runtime/manifest.ts';
import {
  assertBuildInputFingerprints,
  resolveBuildInputFingerprints,
} from '../build-inputs.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../layout.ts';
import { readReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { readPreviousVerification } from '../previous-verification.ts';
import { retainedProductRelease } from '../product-release.ts';
import type { ReusedOutputBindingMap } from '../reused-output.ts';
import {
  processNames,
  processOutputsForActivation,
  selectedProcessesForActivation,
} from './activation-bindings.ts';

/** What the caller of an activation knows that the options do not say. */
export interface ActivationInternal {
  activation?: ReleaseActivationAttempt;
  automaticRecovery?: boolean;
  verifiedReusedOutputBindings?: ReusedOutputBindingMap;
  verifiedCandidateOutputTrees?: Record<string, string>;
  onEvidence?: (evidence: ProcessActivationEvidence) => void;
}

/** What the release being activated is, before a single process is looked at. */
export interface ActivationAdmission {
  layout: ReturnType<typeof createReleaseLayout>;
  metadata: Awaited<ReturnType<typeof readReleaseMetadata>>;
  activeSha: string | null;
  sameRelease: boolean;
  targetBindingStrategy: ReleaseOptions['project']['processActivation']['targetBindingStrategy'];
  allNames: string[];
  selectedProcesses: string[];
  selected: Set<string>;
  unselectedProcesses: string[];
  processOutputs: ReturnType<typeof processOutputsForActivation>;
  planDigest: string;
  previouslyVerified: boolean;
}

/**
 * Decides whether the release may be activated at all: its manifest and build inputs are the ones
 * that were sealed, the release being replaced is the one the plan expected, and which processes the
 * activation is about.
 */
export async function admitActivation(
  options: ReleaseOptions,
  internal: ActivationInternal,
): Promise<ActivationAdmission> {
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  for (const generation of Object.values(metadata.runtimeGenerations ?? {})) {
    await verifyRuntimeGenerationLauncher(generation);
  }
  await retainedProductRelease(options);
  let admittedManifest: Awaited<
    ReturnType<typeof assertProductionRuntimeManifestForActivation>
  > = null;
  if (!internal.automaticRecovery) {
    admittedManifest = await assertProductionRuntimeManifestForActivation({
      layout,
      project: options.project,
      ...readReleasePassportFacts(layout.releaseRoot),
      issuedPorts: options.nodeIssuedPorts,
      previousSha: metadata.previousSha,
      mode: options.command === 'rollback' ? 'retained' : 'candidate',
    });
  } else {
    const retainedManifest = await readProductionRuntimeManifestSource(layout);
    if (retainedManifest !== null) {
      assertSupportedManifestTargetKinds(JSON.parse(retainedManifest));
    }
  }
  assertBuildInputFingerprints(
    metadata.buildInputFingerprints,
    await resolveBuildInputFingerprints(options, { assertPlan: false }),
    'before activation',
  );
  const activeSha = await getActiveReleaseSha(layout);
  if (activeSha !== options.sha) {
    const expected = options.expectedCurrent
      ? options.expectedCurrent
      : metadata.previousSha;
    if (activeSha !== expected) {
      throw new Error(`Current release changed: expected ${expected}, got ${activeSha}`);
    }
  }
  const sameRelease = activeSha === options.sha;
  const targetBindingStrategy =
    options.command === 'rollback' &&
    (metadata.processActivation?.targetBindingStrategy === 'disruptive' ||
      admittedManifest?.routes.length === 0)
      ? 'disruptive'
      : options.project.processActivation.targetBindingStrategy;
  const allNames = processNames(options);
  const selectedProcesses = selectedProcessesForActivation(options, metadata, allNames);
  const selected = new Set(selectedProcesses);
  const unselectedProcesses = allNames.filter((name) => !selected.has(name));
  for (const name of selected) {
    if (!allNames.includes(name)) throw new Error(`Unknown selected process: ${name}`);
  }
  const processOutputs = processOutputsForActivation(options, metadata);
  assertExactKeys('Process output declaration', allNames, processOutputs);

  const planDigest = canonicalDigest(
    options.plan ?? {
      command: 'rollback',
      sha: options.sha,
      selectedProcesses,
      processOutputs,
    },
  );
  const previouslyVerified =
    sameRelease &&
    metadata.activatedAt !== null &&
    metadata.logOffsets !== null &&
    (
      await readPreviousVerification({
        sha: options.sha,
        metadata,
        planDigest,
        verificationReportPath: path.join(
          layout.stateRoot,
          options.project.verificationReportFile,
        ),
      })
    ).verified;
  return {
    layout,
    metadata,
    activeSha,
    sameRelease,
    targetBindingStrategy,
    allNames,
    selectedProcesses,
    selected,
    unselectedProcesses,
    processOutputs,
    planDigest,
    previouslyVerified,
  };
}
