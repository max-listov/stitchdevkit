import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import packageMetadata from '../../../package.json' with { type: 'json' };
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import {
  assertCommandResourceIdentity,
  commandResourceIdentity,
} from '../build/build-resource-identity.ts';
import { partitionReleaseGates } from '../contract/commands.ts';
import { withEvidenceRecordWrite } from '../node/release/evidence-write-lock.ts';
import { readReleasePassportFacts } from '../release/passport-read.ts';
import { assertProductionRuntimeManifestForActivation } from '../runtime/manifest.ts';
import { createRevisionBoundSystemdUnits } from '../supervisor/systemd-boot-binding.ts';
import { createScheduledSystemdUnitsOf } from '../supervisor/systemd-schedule-units.ts';
import { createStandbySystemdUnits } from '../supervisor/systemd-standby-units.ts';
import { verifyRevisionBoundSystemdUnits } from '../supervisor/systemd-unit-artifact.ts';
import {
  assertBuildInputFingerprints,
  resolveBuildInputFingerprints,
} from './build-inputs.ts';
import {
  hashIdentityFiles,
  hashOutputTrees,
  verifyReusedOutputBindings,
} from './candidate.ts';
import { materializeDependencyContent } from './dependency-content-store.ts';
import { type RehearsalReceipt, RehearsalReceiptSchema } from './evidence-schema.ts';
import { porcelainLine, readReleaseStatus } from './git-porcelain.ts';
import { createReleaseLayout, getActiveReleaseSha, pathExists } from './layout.ts';
import { readReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import {
  createEngineOwnedReleasePaths,
  isEngineOwnedReleaseStatusLine,
} from './owned-release-paths.ts';
import type { ReusedOutputBindingMap } from './reused-output.ts';
import type { ReleaseGateEvidence } from './schema-core.ts';
import { wireKitDescriptorPaths } from './wire-kit-descriptors.ts';

function candidateDigest(input: Omit<RehearsalReceipt, 'candidateDigest'>): string {
  return canonicalDigest(input);
}

function dependencyOperationId(
  id: 'topology-walk' | 'content-hashing' | 'object-publication' | 'manifest-publication',
): RehearsalReceipt['artifactOperations'][number]['id'] {
  if (id === 'topology-walk') return 'dependency-topology-walk';
  if (id === 'content-hashing') return 'dependency-content-hashing';
  if (id === 'object-publication') return 'dependency-object-publication';
  return 'dependency-manifest-publication';
}

export async function writeRehearsalReceipt(
  options: ReleaseOptions,
  input: {
    requirements: RehearsalReceipt['requirements'];
    preactivationProbes: RehearsalReceipt['preactivationProbes'];
    probeAttempts: RehearsalReceipt['probeAttempts'];
    probeAttemptEvidence: RehearsalReceipt['probeAttemptEvidence'];
    migrationFingerprint: string | null;
    databaseTransition: RehearsalReceipt['databaseTransition'];
    resetDatabaseGates?: boolean;
  },
): Promise<RehearsalReceipt> {
  if (!options.runnerSha256 || !options.transportRunId) {
    throw new Error('Rehearsal requires runner checksum and transport run identity');
  }
  if (!options.plan) throw new Error('Rehearsal requires a component release plan');
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  assertCommandResourceIdentity(options.project, metadata);
  await verifyRevisionBoundSystemdUnits({
    project: options.project,
    releaseSha: options.sha,
    releaseRoot: layout.releaseRoot,
    issuedPorts: options.nodeIssuedPorts,
  });
  if (options.project.prepareCache) {
    const dependencyContent = await materializeDependencyContent({
      releaseRoot: layout.releaseRoot,
      stateRoot: layout.stateRoot,
      releaseSha: options.sha,
      roots: options.project.prepareCache.candidatePaths,
      ...(metadata.prepareCache && options.runnerSha256
        ? {
            reuse: {
              prepareCacheKey: metadata.prepareCache.key,
              runnerSha256: options.runnerSha256,
            },
          }
        : {}),
    });
    metadata.artifactOperations = [
      ...metadata.artifactOperations.filter(
        (operation) => !operation.id.startsWith('dependency-'),
      ),
      {
        id: 'dependency-content-sealing',
        durationMs: dependencyContent.proofDurationMs,
        bytes: dependencyContent.logicalBytes,
        source: dependencyContent.proof === 'reused' ? 'durable-receipt' : 'measured',
      },
      ...dependencyContent.operations.map(
        (operation): RehearsalReceipt['artifactOperations'][number] => ({
          id: dependencyOperationId(operation.id),
          durationMs: operation.durationMs,
          bytes: dependencyContent.logicalBytes,
          source: dependencyContent.proof === 'reused' ? 'durable-receipt' : 'measured',
        }),
      ),
    ];
  }
  const expectedReusedOutputs = [...options.plan.reusedOutputs].sort();
  const recordedReusedOutputs = Object.keys(metadata.reusedOutputBindings).sort();
  if (canonicalJson(expectedReusedOutputs) !== canonicalJson(recordedReusedOutputs)) {
    const materialized = options.plan.reusedOutputs.filter(
      (output) => metadata.reusedOutputBindings[output] === undefined,
    );
    if (
      canonicalJson(expectedReusedOutputs) !==
      canonicalJson([...recordedReusedOutputs, ...materialized].sort())
    ) {
      throw new Error('Candidate reused-output bindings differ from its component plan');
    }
  }
  const candidateOutputs = [
    ...options.plan.outputs,
    ...options.plan.reusedOutputs.filter(
      (output) => metadata.reusedOutputBindings[output] === undefined,
    ),
  ].sort();
  const outputHashingStartedAt = Date.now();
  const outputTrees = await hashOutputTrees(layout.releaseRoot, candidateOutputs, {
    project: options.project,
  });
  const reusedOutputBindings = await verifyReusedOutputBindings(
    options.project,
    metadata.reusedOutputBindings,
  );
  const artifactOperations: RehearsalReceipt['artifactOperations'] = [
    ...metadata.artifactOperations,
    {
      id: 'candidate-digest',
      durationMs: Date.now() - outputHashingStartedAt,
      bytes: null,
      source: 'measured',
    },
  ];
  const rehearsedAt = new Date();
  const receiptWithoutDigest: Omit<RehearsalReceipt, 'candidateDigest'> = {
    ...commandResourceIdentity(options.project),
    runtimeGenerations: metadata.runtimeGenerations,
    schemaVersion: 3,
    devkitReleaseVersion: packageMetadata.version,
    targetSha: options.sha,
    expectedCurrentSha: await getActiveReleaseSha(layout),
    runnerSha256: options.runnerSha256,
    identityFiles: await hashIdentityFiles(
      layout.releaseRoot,
      options.project.candidate.identityFiles,
    ),
    outputTrees,
    reusedOutputBindings,
    artifactOperations,
    buildInputFingerprints: metadata.buildInputFingerprints,
    migrationFingerprint: input.migrationFingerprint,
    databaseTransition: input.databaseTransition,
    requirements: input.requirements,
    preactivationProbes: input.preactivationProbes,
    probeAttempts: input.probeAttempts,
    probeAttemptEvidence: input.probeAttemptEvidence,
    preparedAt: metadata.preparedAt,
    rehearsedAt: rehearsedAt.toISOString(),
    expiresAt: new Date(
      rehearsedAt.getTime() + options.project.candidate.ttlSeconds * 1000,
    ).toISOString(),
    transportRunId: options.transportRunId,
    gateEvidence: receiptGateEvidence(
      metadata.gateEvidence,
      input.resetDatabaseGates === true,
    ),
    plan: options.plan,
  };
  const receipt = RehearsalReceiptSchema.parse({
    ...receiptWithoutDigest,
    candidateDigest: candidateDigest(receiptWithoutDigest),
  });
  await withEvidenceRecordWrite(layout.rehearsalReceiptPath, async () => {
    await mkdirExactMode(path.dirname(layout.rehearsalReceiptPath), {
      mode: 0o750,
      recursive: true,
    });
    await writeFileAtomic(
      layout.rehearsalReceiptPath,
      `${JSON.stringify(receipt, null, 2)}\n`,
      { mode: 0o640 },
    );
  });
  return receipt;
}

export async function readRehearsalReceipt(
  options: ReleaseOptions,
): Promise<RehearsalReceipt | null> {
  const layout = createReleaseLayout(options);
  if (!(await pathExists(layout.rehearsalReceiptPath))) return null;
  return RehearsalReceiptSchema.parse(
    JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
  );
}

function receiptGateEvidence(
  evidence: ReleaseGateEvidence,
  resetDatabaseGates: boolean,
): ReleaseGateEvidence {
  if (
    !resetDatabaseGates ||
    (evidence.mode !== 'executed' && evidence.mode !== 'split-executed')
  ) {
    return evidence;
  }
  return { ...evidence, databaseGates: [] };
}

function gateEvidenceMatchesReceipt(
  metadataEvidence: ReleaseGateEvidence,
  receiptEvidence: ReleaseGateEvidence,
  options: ReleaseOptions,
): boolean {
  if (canonicalJson(metadataEvidence) === canonicalJson(receiptEvidence)) return true;
  if (receiptEvidence.mode !== 'executed' && receiptEvidence.mode !== 'split-executed') {
    return false;
  }
  if (
    metadataEvidence.mode !== 'executed' &&
    metadataEvidence.mode !== 'split-executed'
  ) {
    return false;
  }
  if (metadataEvidence.mode !== receiptEvidence.mode) return false;
  if (receiptEvidence.databaseGates.length > 0) return false;
  if (metadataEvidence.databaseGates.length === 0) return false;
  const declaredDatabaseGates = new Set(
    partitionReleaseGates(options.project, options.plan).database,
  );
  if (!metadataEvidence.databaseGates.every((id) => declaredDatabaseGates.has(id))) {
    return false;
  }
  const { databaseGates: _metadataDbGates, ...metadataWithoutDbGates } = metadataEvidence;
  const { databaseGates: _receiptDbGates, ...receiptWithoutDbGates } = receiptEvidence;
  return canonicalJson(metadataWithoutDbGates) === canonicalJson(receiptWithoutDbGates);
}

type CandidateOutputVerification =
  | { status: 'measured'; outputTrees: Record<string, string> }
  | { status: 'deferred-to-activation' };

async function assertReceiptBodyIntegrity(
  options: ReleaseOptions,
  layout: ReturnType<typeof createReleaseLayout>,
  receipt: RehearsalReceipt,
  internal: {
    verifiedReusedOutputBindings?: ReusedOutputBindingMap;
    outputVerification?: CandidateOutputVerification;
  } = {},
): Promise<void> {
  /*
   * Asked before the plan, because a changed current release is the cause and a
   * plan mismatch is only its consequence: a plan is computed against what
   * serves, so once `current` moved, the rehearsed plan and a new one can never
   * agree. Reported the other way round, a release activated by a run that then
   * failed its verification sent the operator into repeating the same deploy,
   * which could not succeed.
   */
  const currentSha = await getActiveReleaseSha(layout);
  if (currentSha !== receipt.expectedCurrentSha) {
    throw new Error(
      currentSha === options.sha
        ? `Release ${options.sha} is already serving: an earlier run activated it and did not finish verifying it. Finish it with \`deploy verify\`; repeating the deploy cannot.`
        : `Current release changed after rehearsal: rehearsed against ${receipt.expectedCurrentSha ?? 'no release'}, ${currentSha ?? 'no release'} serves now. Rehearse again.`,
    );
  }
  if (!options.plan || canonicalJson(options.plan) !== canonicalJson(receipt.plan)) {
    throw new Error('Candidate component release plan mismatch');
  }
  const metadata = await readReleaseMetadata(layout);
  if (!gateEvidenceMatchesReceipt(metadata.gateEvidence, receipt.gateEvidence, options)) {
    throw new Error('Candidate gate evidence mismatch');
  }
  if (
    canonicalDigest(metadata.runtimeGenerations ?? null) !==
    canonicalDigest(receipt.runtimeGenerations ?? null)
  ) {
    throw new Error('Candidate runtime generation declaration changed after rehearsal');
  }
  assertCommandResourceIdentity(options.project, receipt);
  assertCommandResourceIdentity(options.project, metadata);
  if (
    canonicalJson(metadata.reusedOutputBindings) !==
    canonicalJson(receipt.reusedOutputBindings)
  ) {
    throw new Error('Candidate reused-output binding evidence changed after rehearsal');
  }
  const identityFiles = await hashIdentityFiles(
    layout.releaseRoot,
    options.project.candidate.identityFiles,
  );
  if (canonicalJson(identityFiles) !== canonicalJson(receipt.identityFiles))
    throw new Error('Candidate identity files changed after rehearsal');
  if (internal.outputVerification?.status !== 'deferred-to-activation') {
    const outputTrees =
      internal.outputVerification?.status === 'measured'
        ? internal.outputVerification.outputTrees
        : await hashOutputTrees(
            layout.releaseRoot,
            [
              ...receipt.plan.outputs,
              ...receipt.plan.reusedOutputs.filter(
                (output) => receipt.reusedOutputBindings[output] === undefined,
              ),
            ].sort(),
            { project: options.project },
          );
    if (canonicalJson(outputTrees) !== canonicalJson(receipt.outputTrees)) {
      throw new Error('Candidate component outputs changed after rehearsal');
    }
  }
  if (
    canonicalJson(internal.verifiedReusedOutputBindings ?? null) !==
    canonicalJson(receipt.reusedOutputBindings)
  ) {
    await verifyReusedOutputBindings(options.project, receipt.reusedOutputBindings);
  }
  const currentBuildInputs = await resolveBuildInputFingerprints(options, {
    assertPlan: false,
  });
  assertBuildInputFingerprints(
    receipt.buildInputFingerprints,
    currentBuildInputs,
    'since rehearsal',
  );
  await assertProductionRuntimeManifestForActivation({
    layout,
    project: options.project,
    ...readReleasePassportFacts(layout.releaseRoot),
    issuedPorts: options.nodeIssuedPorts,
    previousSha: receipt.expectedCurrentSha,
  });
  const managedUnits = [
    ...createRevisionBoundSystemdUnits({
      project: options.project,
      releaseSha: options.sha,
      issuedPorts: options.nodeIssuedPorts,
    }),
    ...createStandbySystemdUnits({
      project: options.project,
      releaseSha: options.sha,
      issuedPorts: options.nodeIssuedPorts,
      standbyPorts: options.nodeIssuedStandbyPorts,
    }),
  ];
  const engineOwnedPaths = createEngineOwnedReleasePaths(
    [
      ...managedUnits.map((unit) => unit.unit),
      ...createScheduledSystemdUnitsOf({
        project: options.project,
        releaseSha: options.sha,
      }).flatMap((units) => [units.service.unit, units.timer.unit]),
    ],
    options.project.stateDirectories,
    managedUnits.flatMap((unit) => (unit.logPolicyContents ? [unit.unit] : [])),
    wireKitDescriptorPaths(options.project, layout.releaseRoot),
  );
  /*
   * Engine-owned release evidence cannot count as consumer drift. Exact path
   * filtering avoids a hidden project gitignore requirement without masking
   * anything else below `.release/`. Read with `-z`, so a declared name with a
   * space is still the name the engine owns rather than a quoted stranger.
   */
  const drift = (await readReleaseStatus(layout.releaseRoot, { ignored: false }))
    .map(porcelainLine)
    .filter((line) => !isEngineOwnedReleaseStatusLine(line, engineOwnedPaths));
  if (drift.length > 0)
    throw new Error('Prepared candidate worktree changed after rehearsal');
}

/**
 * Prove a stale retained receipt is otherwise completely intact before re-sealing it.
 * Only TTL expiry, runner checksum, or DevKit release version may differ; tampered outputs,
 * receipt checksums, worktree drift, or changed plans fail closed instead of being re-hashed.
 */
export async function assertRetainedReceiptIntactForReseal(
  options: ReleaseOptions,
  receipt: RehearsalReceipt,
): Promise<void> {
  const layout = createReleaseLayout(options);
  await verifyRevisionBoundSystemdUnits({
    project: options.project,
    releaseSha: options.sha,
    releaseRoot: layout.releaseRoot,
    issuedPorts: options.nodeIssuedPorts,
    standbyPorts: options.nodeIssuedStandbyPorts,
  });
  const { candidateDigest: storedDigest, ...receiptContent } = receipt;
  if (candidateDigest(receiptContent) !== storedDigest)
    throw new Error('Candidate receipt checksum mismatch');
  if (receipt.targetSha !== options.sha) throw new Error('Candidate SHA mismatch');
  await assertReceiptBodyIntegrity(options, layout, receipt);
}

/**
 * Why a receipt no longer vouches for the run that reads it, or `null` while it does: it was sealed
 * by another runner, by another version of this package, or longer ago than it is good for.
 */
export function staleRehearsalReceiptReason(
  receipt: Pick<RehearsalReceipt, 'runnerSha256' | 'devkitReleaseVersion' | 'expiresAt'>,
  options: Pick<ReleaseOptions, 'runnerSha256'>,
  now: number = Date.now(),
): 'runner' | 'version' | 'expired' | null {
  if (receipt.runnerSha256 !== options.runnerSha256) return 'runner';
  if (receipt.devkitReleaseVersion !== packageMetadata.version) return 'version';
  if (Date.parse(receipt.expiresAt) <= now) return 'expired';
  return null;
}

const STALE_RECEIPT_REFUSAL: Record<'runner' | 'version' | 'expired', string> = {
  runner: 'Candidate runner checksum mismatch',
  version: 'Candidate DevKit release version mismatch',
  expired: 'Candidate receipt expired; run rehearsal again',
};

export async function validateRehearsalReceipt(
  options: ReleaseOptions,
  internal: {
    verifiedReusedOutputBindings?: ReusedOutputBindingMap;
    outputVerification?: CandidateOutputVerification;
  } = {},
): Promise<RehearsalReceipt> {
  if (!options.candidateDigest || !options.runnerSha256) {
    throw new Error('Deploy requires candidate digest and checksum from rehearsal');
  }
  const layout = createReleaseLayout(options);
  await verifyRevisionBoundSystemdUnits({
    project: options.project,
    releaseSha: options.sha,
    releaseRoot: layout.releaseRoot,
    issuedPorts: options.nodeIssuedPorts,
    standbyPorts: options.nodeIssuedStandbyPorts,
  });
  if (!(await pathExists(layout.rehearsalReceiptPath))) {
    throw new Error('Candidate receipt is missing; run rehearsal again');
  }
  const receipt = RehearsalReceiptSchema.parse(
    JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
  );
  const { candidateDigest: storedDigest, ...receiptContent } = receipt;
  if (candidateDigest(receiptContent) !== storedDigest)
    throw new Error('Candidate receipt checksum mismatch');
  if (receipt.targetSha !== options.sha) throw new Error('Candidate SHA mismatch');
  if (receipt.candidateDigest !== options.candidateDigest)
    throw new Error('Candidate digest mismatch');
  const stale = staleRehearsalReceiptReason(receipt, options);
  if (stale !== null) throw new Error(STALE_RECEIPT_REFUSAL[stale]);
  await assertReceiptBodyIntegrity(options, layout, receipt, internal);
  return receipt;
}
