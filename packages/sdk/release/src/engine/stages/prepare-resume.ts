import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import { assertCommandResourceIdentity } from '../../build/build-resource-identity.ts';
import {
  assertBuildInputFingerprints,
  resolveBuildInputFingerprints,
} from '../build-inputs.ts';
import { operatorLine } from '../command-output.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  PREWARM_MARKER_NAME,
  pathExists,
  type ReleaseLayout,
} from '../layout.ts';
import {
  activationIsSettled,
  candidateIsBound,
  readReleaseMetadata,
  readReleaseRetentionMetadata,
} from '../metadata.ts';
import { assertCandidateRuntimeLauncherMatches } from '../node-runtime-launcher.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { buildEnvironmentFileOf } from '../output-environment-files.ts';
import { PrepareCacheEvidenceSchema } from '../prepare-cache-evidence.ts';
import { assertPreparedPlanDigest } from '../previous-verification.ts';
import { assertPreparedInstallation } from '../product-release.ts';
import { releaseEnvironmentFor } from '../release-binding.ts';
import {
  PrebuiltCandidateSchema,
  PrebuiltCandidateUnusable,
  prebuiltEnvironmentDrift,
} from './prebuilt-candidate.ts';
import {
  assertCandidateCoversPlan,
  assertCandidateIsReplaceable,
  assertRetainedCandidateBoundary,
  discardCandidate,
} from './prepare-candidate.ts';
import type {
  PrepareOperation,
  PrepareSourcesInput,
  ReleaseSourcePreparation,
} from './prepare-types.ts';

export const PrewarmMarkerSchema = z.object({
  commandResourceDigest: Sha256HexSchema.optional(),
  schemaVersion: z.literal(1),
  sha: GitShaSchema,
  coldPrepare: z.boolean(),
  prepareCache: PrepareCacheEvidenceSchema.nullable(),
  preparedAt: UtcInstantSchema,
  preparedPlanDigest: Sha256HexSchema.optional(),
  /** Present when the prewarm also built the candidate. */
  prebuilt: PrebuiltCandidateSchema.optional(),
});

export function prewarmMarker(releaseRoot: string): string {
  return path.join(releaseRoot, PREWARM_MARKER_NAME);
}

export async function resumePreparedSources({
  options,
  layout,
  input,
  operations,
}: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  input: PrepareSourcesInput;
  operations: PrepareOperation[];
}): Promise<ReleaseSourcePreparation | z.infer<typeof PrewarmMarkerSchema> | null> {
  let resumedPrewarm: z.infer<typeof PrewarmMarkerSchema> | null = null;
  if (await pathExists(layout.releaseRoot)) {
    if (await pathExists(layout.metadataPath)) {
      const metadata = await readReleaseMetadata(layout);
      await assertPreparedInstallation(options, metadata);
      if (metadata.sha !== options.sha)
        throw new Error('Existing release metadata mismatch');
      if (options.plan) assertPreparedPlanDigest(metadata, canonicalDigest(options.plan));
      if (metadata.productRelease) {
        assertCommandResourceIdentity(options.project, metadata);
        assertCandidateCoversPlan(metadata.builtOutputs, options.plan);
        await assertRetainedCandidateBoundary(layout, input.runtimeBoundary);
      }
      const fingerprints = await resolveBuildInputFingerprints(options, {
        allowPendingContent: true,
      });
      try {
        assertCommandResourceIdentity(options.project, metadata);
        await assertCandidateRuntimeLauncherMatches(options, metadata);
        assertBuildInputFingerprints(
          metadata.buildInputFingerprints,
          fingerprints,
          'since candidate preparation',
        );
        if (options.plan?.buildInputFingerprints) {
          assertBuildInputFingerprints(
            metadata.buildInputFingerprints,
            options.plan.buildInputFingerprints,
            'between candidate identity and sealed plan',
          );
        }
        assertCandidateCoversPlan(metadata.builtOutputs, options.plan);
        await assertRetainedCandidateBoundary(layout, input.runtimeBoundary);
        operatorLine(`✓ release already prepared: ${options.sha}`);
        return {
          mode: 'already-prepared',
          gateEvidence: metadata.gateEvidence,
          coldPrepare: false,
          prepareCache: null,
          gateCaches: [],
          buildInputFingerprints: fingerprints,
          buildCaches: [],
          gateCreatedReusedOutputs: [],
          releaseInventoryOperation: null,
          operations: [...operations],
        };
      } catch (error) {
        if (metadata.productRelease) throw error;
        const activeSha = await getActiveReleaseSha(layout);
        /*
         * Whether the fleet has moved on is read from the serving generation
         * rather than assumed from this one's history. A failed activation
         * stamps `activatedAt` on a candidate the rollback has already left
         * behind, and treating that stamp as a live binding is what locked a
         * production host: the candidate could not be replaced, and nothing
         * short of `rm -rf` could make it stop looking bound.
         */
        // tolerates: metadata of the serving generation that cannot be read; it reads as "not settled", which keeps the candidate bound.
        const activeRetention =
          activeSha !== null && activeSha !== options.sha
            ? await readReleaseRetentionMetadata(
                createReleaseLayout({ ...options, sha: activeSha }),
              ).catch(() => null)
            : null;
        assertCandidateIsReplaceable(error, {
          bound: candidateIsBound({
            sha: options.sha,
            activeSha,
            metadata,
            activeActivationSettled: activationIsSettled(activeRetention),
          }),
        });
        await discardCandidate(layout, options.sha, error);
      }
    }
    const markerPath = prewarmMarker(layout.releaseRoot);
    if (await pathExists(markerPath)) {
      if (options.deploymentInstall)
        throw new Error('deployment-install-prewarmed-candidate-conflict');
      resumedPrewarm = PrewarmMarkerSchema.parse(await Bun.file(markerPath).json());
      if (resumedPrewarm.sha !== options.sha) {
        throw new Error('Prewarm marker SHA mismatch');
      }
      if (
        options.plan &&
        resumedPrewarm.preparedPlanDigest !== canonicalDigest(options.plan)
      )
        throw new Error(
          'prewarm-composition-mismatch: evidence belongs to a different plan',
        );
      try {
        assertCommandResourceIdentity(options.project, resumedPrewarm);
        /* Built outputs are taken only for what they were built from, given and bound to. */
        if (resumedPrewarm.prebuilt) {
          assertBuildInputFingerprints(
            resumedPrewarm.prebuilt.buildInputFingerprints,
            await resolveBuildInputFingerprints(options, { allowPendingContent: true }),
            'since the prewarm built the candidate',
          );
          const drift = prebuiltEnvironmentDrift({
            prebuilt: resumedPrewarm.prebuilt,
            current: {
              releaseEnvironment: releaseEnvironmentFor(options),
              environmentFile: await buildEnvironmentFileOf(options, layout),
              runnerSha256: options.runnerSha256,
            },
            environmentFilePath: layout.environmentFile,
          });
          if (drift !== null)
            throw new PrebuiltCandidateUnusable(`${drift}; prepare a fresh candidate`);
          const serving = await getActiveReleaseSha(layout);
          if (serving !== resumedPrewarm.prebuilt.previousSha)
            throw new Error(
              `The prewarm built the candidate against serving release ${resumedPrewarm.prebuilt.previousSha ?? 'none'}; ${serving ?? 'none'} serves now. Prepare a fresh candidate`,
            );
        }
      } catch (error) {
        await discardCandidate(layout, options.sha, error);
        return null;
      }
      if (input.gates === 'defer') {
        return {
          mode: 'sources-prewarmed',
          gateEvidence: null,
          coldPrepare: resumedPrewarm.coldPrepare,
          prepareCache: resumedPrewarm.prepareCache,
          gateCaches: [],
          buildInputFingerprints: await resolveBuildInputFingerprints(options, {
            allowPendingContent: true,
          }),
          buildCaches: [],
          gateCreatedReusedOutputs: [],
          releaseInventoryOperation: null,
          operations: [...operations],
        };
      }
      await rm(markerPath);
      operatorLine(`✓ resumed prewarmed candidate: ${options.sha}`);
    }
  }
  return resumedPrewarm;
}
