import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import { resolveBuildInputFingerprints } from '../build-inputs.ts';
import { prepareHostRequirements } from '../candidate.ts';
import { recordDatabaseGates } from '../metadata.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { prepareRelease } from '../stages/prepare.ts';
import { buildRelease } from '../stages/prepare-build.ts';
import { prepareReleaseSources } from '../stages/prepare-sources.ts';
import type { PrepareOperation } from '../stages/prepare-types.ts';
import type { ReleaseRunContext } from './context.ts';
import {
  contentStage,
  databaseGateStage,
  migrateStage,
  seedStage,
} from './database-stages.ts';
import { runRuntimeStage } from './runtime-admission.ts';
import { runStage } from './stage-runner.ts';

/** What every preparation reports about itself, whichever way the candidate was prepared. */
function recordPrepareTelemetry(
  context: ReleaseRunContext,
  prepared: {
    coldPrepare: boolean;
    prepareCache: ReleaseRunContext['prepareCacheEvidence'];
    operations: readonly PrepareOperation[];
  },
): void {
  context.coldPrepare = prepared.coldPrepare;
  context.prepareCacheEvidence = prepared.prepareCache;
  context.prepareOperations = [...context.prepareOperations, ...prepared.operations];
}

/**
 * Prewarm: sources, and the builds when no stage has to change the database before them; gates
 * deferred. Nothing about the candidate is sealed, so nothing activates or reuses it.
 */
export async function prewarmSources(context: ReleaseRunContext): Promise<void> {
  const sources = await runStage(context, 'prepare', 'Prewarm candidate sources', () =>
    prepareReleaseSources(context.options, {
      gates: 'defer',
      build: !context.mutationBeforeBuild,
    }),
  );
  recordPrepareTelemetry(context, sources);
}

/**
 * Prepare and check the immutable release in one stage.
 *
 * `runtimeBoundary` reads the boundary a retained candidate is judged against. It is asked
 * inside the stage, before the preparation that could still replace the candidate, so what it
 * takes and what it refuses belong to `prepare`.
 */
export async function prepareImmutableRelease(
  context: ReleaseRunContext,
  label: string,
  runtimeBoundary?: (
    privateEnvironment: PrivateRuntimeEnvironment,
  ) => Promise<Parameters<typeof prepareRelease>[1]>,
): Promise<void> {
  const prepared = await runRuntimeStage(
    context,
    'prepare',
    label,
    async (privateEnvironment) =>
      prepareRelease(
        context.options,
        await runtimeBoundary?.(privateEnvironment),
        context.gateProgressEnvironment,
      ),
  );
  context.candidateReused = prepared.candidateReused;
  context.gateEvidence = prepared.gateEvidence;
  recordPrepareTelemetry(context, prepared);
  context.gateCacheHits = prepared.gateCaches;
  context.buildCacheHits = prepared.buildCaches;
  context.buildInputFingerprints = prepared.buildInputFingerprints;
}

/**
 * The route of a project whose builds read the database: sources first, then the database
 * and content stages, then the build of the migrated candidate.
 *
 * The preflight of this route comes after the database stages, so a host capability that
 * prepares itself is prepared here, with the sources: a host that cannot hold it refuses the
 * release before a migration runs, not after one.
 *
 * `seed` says whether the route seeds initial data. Database gates run unpersisted here and
 * are recorded after the build, once the candidate they belong to exists.
 */
export async function prepareSourcesMutateBuild(
  context: ReleaseRunContext,
  seed: boolean,
): Promise<void> {
  const { options, layout } = context;
  const sources = await runRuntimeStage(
    context,
    'prepare',
    'Prepare candidate sources',
    async (privateEnvironment) => {
      const prepared = await prepareReleaseSources(options, {
        gates: 'run',
        gateProgressEnvironment: context.gateProgressEnvironment,
      });
      await measureStageOperation('host-requirements', () =>
        prepareHostRequirements(options, privateEnvironment),
      );
      if (
        options.processMode === 'supervisor' &&
        options.project.processSupervisor.preflightAccess
      ) {
        await measureStageOperation('deployment-access-tools', async () => {
          await options.project.processSupervisor.preflightAccess?.();
        });
      }
      return prepared;
    },
  );
  context.candidateReused = sources.mode === 'already-prepared';
  context.gateEvidence = sources.gateEvidence;
  recordPrepareTelemetry(context, sources);
  context.gateCacheHits = sources.gateCaches;
  await migrateStage(context);
  if (seed) await seedStage(context);
  if (context.contentSelected) await contentStage(context);
  await databaseGateStage(context, false);
  if (context.gateEvidence && sources.mode !== 'sources-prewarmed')
    sources.gateEvidence = context.gateEvidence;
  sources.buildInputFingerprints = await resolveBuildInputFingerprints(options);
  await runStage(context, 'build', 'Build migrated candidate', () =>
    buildRelease(options, sources),
  );
  if (context.databaseGates.length > 0)
    await recordDatabaseGates(layout, context.databaseGates);
  context.buildCacheHits = sources.buildCaches;
  context.buildInputFingerprints = sources.buildInputFingerprints;
}
