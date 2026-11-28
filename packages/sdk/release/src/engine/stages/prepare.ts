import type { BuildCacheOutcome } from '../build-cache.ts';
import type { GateCacheOutcome } from '../gate-cache.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import type { PrepareCacheEvidence } from '../prepare-cache-evidence.ts';
import type { ReleaseGateEvidence } from '../schema-core.ts';
import { buildRelease } from './prepare-build.ts';
import { prepareReleaseSources } from './prepare-sources.ts';
import type { PrepareOperation } from './prepare-types.ts';

export async function prepareRelease(
  options: ReleaseOptions,
  runtimeBoundary?: {
    migrationFingerprint: string | null;
    databaseTransition: unknown;
    requirements: unknown;
  },
  gateProgressEnvironment?: Readonly<Record<string, string>>,
): Promise<{
  gateEvidence: ReleaseGateEvidence;
  coldPrepare: boolean;
  prepareCache: PrepareCacheEvidence | null;
  gateCaches: GateCacheOutcome[];
  buildInputFingerprints: Record<string, string>;
  buildCaches: BuildCacheOutcome[];
  candidateReused: boolean;
  operations: readonly PrepareOperation[];
}> {
  const sources = await prepareReleaseSources(options, {
    gates: 'run',
    ...(runtimeBoundary ? { runtimeBoundary } : {}),
    ...(gateProgressEnvironment ? { gateProgressEnvironment } : {}),
  });
  const gateEvidence = await buildRelease(options, sources);
  return {
    gateEvidence,
    /*
     * Builds a prewarm ran are named with the time they took there. The stage did not spend
     * it, and a release that reads no build among its operations would read as one that built
     * nothing.
     */
    operations:
      sources.mode === 'sources-prepared' && sources.prebuilt
        ? [
            ...sources.operations,
            { id: 'prewarm-build', durationMs: sources.prebuilt.durationMs },
          ]
        : sources.operations,
    coldPrepare: sources.coldPrepare,
    prepareCache: sources.prepareCache,
    gateCaches: sources.gateCaches,
    buildInputFingerprints: sources.buildInputFingerprints,
    buildCaches: sources.buildCaches,
    candidateReused: sources.mode === 'already-prepared',
  };
}
