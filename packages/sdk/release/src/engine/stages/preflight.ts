import { readFile } from 'node:fs/promises';
import { presenceOf } from '../../../../src/fs-presence.ts';
import type { ReleaseProbe } from '../../contract/adapters.ts';
import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import { resolveReleaseCommand } from '../../contract/environment.ts';
import { resolveReleaseObservationIdentity } from '../../contract/observation.ts';
import {
  hostAppsCatalogFileFor,
  registerHostAppsDeployment,
} from '../../host-apps/catalog.ts';
import type { ReleaseActivationAttempt } from '../../managed-application/application-activation-attempt.ts';
import {
  classifyNodeSurface,
  describeNodeSurfaceRefusal,
  readInstalledNodeSurface,
} from '../../node/update/surface.ts';
import { ReleaseProbeFailure } from '../../release/probe-failure.ts';
import { readProductionRuntimeManifest } from '../../runtime/manifest.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../command.ts';
import { operatorLine } from '../command-output.ts';
import type { DatabaseTransitionPlan } from '../database-evidence-schema.ts';
import { planDatabaseTransition } from '../database-transition.ts';
import {
  BootstrapSeedMarkerSchema,
  type ProbeAttemptEvidence,
} from '../evidence-schema.ts';
import { createReleaseLayout, ensureReleaseDirectories } from '../layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import {
  databaseInspectionContextFor,
  runtimeEnvironmentFor,
  touchedDatabase,
} from '../release-binding.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { attemptReleaseProbe } from './probe-attempts.ts';
import { selectRollbackProbes } from './rollback-probes.ts';

interface ProbePhaseResult {
  statuses: Record<string, 'passed' | 'optional-disabled'>;
  attempts: Record<string, number>;
  attemptEvidence: Record<string, ProbeAttemptEvidence[]>;
}

export class ReleaseProbePhaseFailure extends ReleaseProbeFailure {
  readonly phase: ReleaseProbe['phase'];
  readonly statuses: Record<string, 'passed' | 'optional-disabled'>;
  readonly attempts: Record<string, number>;
  readonly attemptEvidence: Record<string, ProbeAttemptEvidence[]>;

  constructor(input: {
    phase: ReleaseProbe['phase'];
    statuses: Record<string, 'passed' | 'optional-disabled'>;
    attempts: Record<string, number>;
    attemptEvidence: Record<string, ProbeAttemptEvidence[]>;
    failures: Error[];
  }) {
    const first = input.failures[0];
    super(
      first instanceof ReleaseProbeFailure ? first.kind : 'runtime',
      input.failures.length === 1
        ? (first?.message ?? `Probe failed in ${input.phase}`)
        : `Probe wave failed in ${input.phase}: ${input.failures.map((failure) => failure.message).join('; ')}`,
      { cause: first },
    );
    this.name = 'ReleaseProbePhaseFailure';
    this.phase = input.phase;
    this.statuses = input.statuses;
    this.attempts = input.attempts;
    this.attemptEvidence = input.attemptEvidence;
  }
}

export async function preflightRelease(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<{
  migrationFingerprint: string | null;
  databaseTransition: DatabaseTransitionPlan | null;
  preactivationProbes: Record<string, 'passed' | 'optional-disabled'>;
  probeAttempts: Record<string, number>;
  probeAttemptEvidence: Record<string, ProbeAttemptEvidence[]>;
}> {
  const layout = createReleaseLayout(options);
  const metadata = await measureStageOperation('release-metadata', () =>
    readReleaseMetadata(layout),
  );
  if (metadata.sha !== options.sha) throw new Error('Release metadata SHA mismatch');
  await ensureReleaseDirectories(layout);
  /*
   * Refused before any runtime mutation and before the release pays for a
   * probe, a migration or an activation. The same function answers the
   * read-only question an operator can ask beforehand, so the two verdicts
   * cannot drift apart.
   */
  const surface = classifyNodeSurface({
    node: await measureStageOperation('node-surface', () =>
      readInstalledNodeSurface(layout.stateRoot),
    ),
    project: options.project.nodeSurface ?? null,
  });
  if (surface.status === 'surface-incompatible') {
    throw new Error(describeNodeSurfaceRefusal(surface));
  }
  /*
   * A project that asks the node to own runtime targets must name its deployment,
   * and it must hear that before a candidate is prepared rather than at
   * activation, when the release has already paid for everything.
   */
  if (
    options.project.runtimeManifest &&
    !resolveReleaseObservationIdentity(options.project)
  ) {
    throw new Error(
      'Runtime manifest requires a deployment name: declare project.deployment as { deploymentId, environment }',
    );
  }
  await measureStageOperation('runtime-current', () =>
    options.project.runtime.assertCurrent(layout.releaseRoot),
  );
  if (
    options.processMode === 'supervisor' &&
    options.project.processSupervisor.preflightAccess
  ) {
    await measureStageOperation('deployment-access-tools', async () => {
      await options.project.processSupervisor.preflightAccess?.();
    });
  }
  if (options.project.hostApps?.enabled) {
    await measureStageOperation('host-apps-check', async () => {
      const manifest = await readProductionRuntimeManifest(layout);
      const catalogFile = manifest
        ? hostAppsCatalogFileFor({ nodeStateRoot: options.nodeStateRoot, manifest })
        : null;
      if (manifest && catalogFile)
        await registerHostAppsDeployment({
          catalogFile,
          runtimeRoot: layout.runtimeRoot,
          manifest,
          checkOnly: true,
        });
    });
  }

  const runtimeEnv = runtimeEnvironmentFor(options, privateEnvironment);
  if (options.project.commands.preflight) {
    await runStageCommand({
      ...resolveReleaseCommand(layout.releaseRoot, options.project.commands.preflight),
      env: runtimeEnv,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }

  let databaseTransition: DatabaseTransitionPlan | null = null;
  if (touchedDatabase(options)) {
    databaseTransition = await measureStageOperation('database-transition-plan', () =>
      planDatabaseTransition(
        options,
        databaseInspectionContextFor(options, privateEnvironment),
      ),
    );
    const pending = databaseTransition?.pendingMigrations ?? [];
    operatorLine(
      pending.length === 0
        ? '✓ database migrations are up to date'
        : `→ pending migrations (${databaseTransition?.strategy}): ${pending.join(', ')}`,
    );
  } else if (options.project.database) {
    operatorLine('→ database preflight skipped: sealed plan has no database impact');
  } else {
    operatorLine('→ database: not configured');
  }
  const probeResult = await measureStageOperation('pre-activation-probes', () =>
    runProbePhase(options, privateEnvironment, 'pre-activation'),
  );
  await measureStageOperation('release-metadata', () =>
    writeReleaseMetadata(layout, {
      ...metadata,
      preflightProbes: probeResult.statuses,
      preflightProbeAttempts: probeResult.attempts,
      preflightProbeAttemptEvidence: probeResult.attemptEvidence,
    }),
  );
  return {
    migrationFingerprint: databaseTransition?.pendingFingerprint ?? null,
    databaseTransition,
    preactivationProbes: probeResult.statuses,
    probeAttempts: probeResult.attempts,
    probeAttemptEvidence: probeResult.attemptEvidence,
  };
}

/**
 * Say which stage owes a probe its data, rather than blaming the product.
 *
 * A probe whose principal the seed creates answers "authorization required" on
 * a database nobody has seeded. Reported as a probe failure that is a broken
 * product; reported as what it is, it is a first deployment that has not been
 * populated yet. The two need different actions from an operator, so they must
 * not read alike.
 *
 * Only the message changes. The release still fails — a candidate that cannot
 * prove itself is not activated on the strength of an explanation.
 */
async function explainSeedDependency(
  options: ReleaseOptions,
  probe: ReleaseProbe,
  error: unknown,
): Promise<unknown> {
  if (probe.requires !== 'seeded') return error;
  const layout = createReleaseLayout(options);
  const read = await presenceOf(() => readFile(layout.bootstrapSeedMarkerPath, 'utf8'));
  /* A marker that cannot be read says nothing about the seed: the probe's own error stands unexplained. */
  if (read.status === 'unavailable') return error;
  const marker = read.status === 'ok' ? read.value : null;
  const seeded =
    marker !== null &&
    BootstrapSeedMarkerSchema.parse(JSON.parse(marker)).status === 'complete';
  if (seeded) return error;
  return new Error(
    `release-probe-needs-seeded-data: ${probe.id} declares it needs seeded product data, and this release completed no seed stage. This is the expected state of a first deployment, not a broken product: route the seed — declare database.inspectSeed so the database decides, or run the release as bootstrap.`,
    { cause: error },
  );
}

/**
 * Every probe phase runs with the private file under the release binding, from the snapshot of the
 * operation that runs it, so a probe sees the same values before and after activation.
 */
export async function runProbePhase(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  phase: ReleaseProbe['phase'],
  activation?: ReleaseActivationAttempt,
  completed?: ProbePhaseResult,
): Promise<ProbePhaseResult> {
  const releaseEnv = runtimeEnvironmentFor(options, privateEnvironment);
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  const processBindings = metadata.processActivation?.bindings ?? {};
  const statuses = { ...completed?.statuses };
  const attempts = { ...completed?.attempts };
  const attemptEvidence = { ...completed?.attemptEvidence };
  const declared =
    options.command === 'rollback'
      ? await selectRollbackProbes(layout, options.project.probes)
      : options.project.probes;
  const selected = declared.filter(
    (probe) =>
      probe.phase === phase && (!options.plan || options.plan.probes.includes(probe.id)),
  );
  const selectedIds = new Set(selected.map((probe) => probe.id));
  for (const probe of selected) {
    for (const dependency of probe.dependsOn ?? []) {
      if (!selectedIds.has(dependency) && !completed?.statuses[dependency]) {
        throw new Error(
          `Selected probe dependency is missing: ${probe.id} -> ${dependency}`,
        );
      }
    }
  }
  for (const wave of batchReleaseProbes(
    selected,
    Object.keys(completed?.statuses ?? {}),
  )) {
    const outcomes = await Promise.allSettled(
      wave.map(async (probe) => {
        const availability = probe.availability;
        const missingEnvironment = availability?.environmentNames.filter(
          (name) => !releaseEnv[name],
        );
        if (availability && missingEnvironment?.length) {
          if (availability.requirement === 'required') {
            throw new Error(
              `Required probe capability is missing: ${probe.id} requires ${missingEnvironment.join(', ')}`,
            );
          }
          statuses[probe.id] = 'optional-disabled';
          attempts[probe.id] = 1;
          attemptEvidence[probe.id] = [
            {
              attempt: 1,
              durationMs: 0,
              outcome: 'passed',
              classification: null,
              reason: null,
              responseStatus: null,
            },
          ];
          operatorLine(
            `→ ${probe.id}: optional-disabled — ${missingEnvironment.join(', ')} absent`,
          );
          return;
        }
        try {
          await attemptReleaseProbe(
            probe,
            {
              activation: activation ?? null,
              project: options.project,
              sha: options.sha,
              releaseRoot: layout.releaseRoot,
              stateRoot: layout.stateRoot,
              environment: releaseEnv,
              processBindings,
            },
            {
              started: (attempt) => {
                attempts[probe.id] = attempt;
              },
              recorded: (evidence) => {
                attemptEvidence[probe.id] = [
                  ...(attemptEvidence[probe.id] ?? []),
                  evidence,
                ];
              },
            },
          );
        } catch (error) {
          throw await explainSeedDependency(options, probe, error);
        }
        statuses[probe.id] = 'passed';
      }),
    );
    const failures = outcomes.flatMap((outcome, index) =>
      outcome.status === 'rejected'
        ? [
            outcome.reason instanceof Error
              ? outcome.reason
              : new Error(`Probe failed: ${wave[index]?.id}`, { cause: outcome.reason }),
          ]
        : [],
    );
    if (failures.length > 0) {
      throw new ReleaseProbePhaseFailure({
        phase,
        statuses,
        attempts,
        attemptEvidence,
        failures,
      });
    }
  }
  return { statuses, attempts, attemptEvidence };
}

export function batchReleaseProbes(
  probes: ReleaseProbe[],
  completedIds: readonly string[] = [],
): ReleaseProbe[][] {
  const pending = new Map(probes.map((probe) => [probe.id, probe]));
  const completed = new Set(completedIds);
  const waves: ReleaseProbe[][] = [];
  while (pending.size > 0) {
    const wave = [...pending.values()]
      .filter((probe) =>
        (probe.dependsOn ?? []).every((dependency) => completed.has(dependency)),
      )
      .sort((left, right) => left.id.localeCompare(right.id));
    if (wave.length === 0) {
      throw new Error('Selected probe dependency graph contains a cycle');
    }
    waves.push(wave);
    for (const probe of wave) {
      pending.delete(probe.id);
      completed.add(probe.id);
    }
  }
  return waves;
}
