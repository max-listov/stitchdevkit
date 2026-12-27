import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import type { SourceGateOperation } from '../build/source-gate-timing.ts';
import { measureSourceGate } from '../build/source-gate-timing.ts';
import { partitionReleaseGatesByExecution } from '../contract/commands.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import {
  type RetiredDeploymentHandoff,
  withMaterializedRetiredHandoff,
} from '../deployment/retired-handoff.ts';
import { operatorLine } from '../engine/command-output.ts';
import type { ExecutedCommandWitness } from '../engine/command-satisfaction.ts';
import {
  describeGateCacheOutcome,
  restoreGateCaches,
  saveGateCaches,
} from '../engine/gate-cache.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import {
  type ExecutedGateEvidence,
  executeOwnedReleaseGates,
} from '../plan/gate-execution.ts';
import { holdLocalCheckState } from '../runner/local-check-cache.ts';
import { installedSuiteIdentity } from './source-gate-proof.ts';

/** The gates' evidence, and whether a gate cache warmed them: a warm run is no proof from scratch. */
interface GatedSourceRun {
  execution: ExecutedGateEvidence;
  warm: boolean;
}

/**
 * Run the source gates between the restore and the save of the gate caches the project declares.
 *
 * The clone is fresh for every release, so without this a tool's incremental state never
 * outlived one run: a type check of 79 s and 6.7 GiB cold ran that way every time, where 5.5 s
 * and 1.1 GiB were enough with its build info. The caches are kept where this user's local
 * checks keep their state, under the same lock and the same retirement by age, and are restored
 * and saved by the functions a node uses: one key, one manifest, one pruning rule. A project
 * that declares none takes the path it always took.
 */
export async function gatedWithToolCaches(input: {
  project: RepositoryReleaseProject;
  plan: ComponentReleasePlan;
  workspace: string;
  operations: SourceGateOperation[];
  generated: ExecutedCommandWitness | null;
  stateRoot: string;
  stateEnvironment: Record<string, string>;
  signal?: AbortSignal;
  retiredHandoff?: RetiredDeploymentHandoff | null;
}): Promise<GatedSourceRun> {
  const gates = (alreadyExecuted: readonly NonNullable<typeof input.generated>[]) =>
    measureSourceGate(input.operations, 'gate-execution', () =>
      withMaterializedRetiredHandoff(
        input.retiredHandoff,
        (handoffEnv) =>
          executeOwnedReleaseGates({
            project: input.project,
            projectRoot: input.workspace,
            plan: input.plan,
            executing: 'source',
            env: { ...input.stateEnvironment, ...handoffEnv },
            ...(input.signal ? { signal: input.signal } : {}),
            ...(alreadyExecuted.length ? { alreadyExecuted } : {}),
          }),
        { repositoryRoot: input.workspace },
      ),
    );
  const cold = async (): Promise<GatedSourceRun> => ({
    execution: await gates(input.generated ? [input.generated] : []),
    warm: false,
  });
  if (input.project.gateCaches.length === 0) return cold();
  await mkdirExactMode(input.stateRoot, { mode: 0o750, recursive: true });
  /* The engine's identity in the key: on a node it is the runner's digest, here the installed suite. */
  const suite = await installedSuiteIdentity();
  let held = false;
  const cached = holdLocalCheckState(
    input.stateRoot,
    async (): Promise<GatedSourceRun> => {
      held = true;
      const restored = await measureSourceGate(
        input.operations,
        'gate-cache-restore',
        () =>
          restoreGateCaches({
            project: input.project,
            releaseRoot: input.workspace,
            stateRoot: input.stateRoot,
            runnerSha256: suite,
            planKind: input.plan.kind,
            plannedGates: partitionReleaseGatesByExecution(input.project, input.plan)
              .source,
          }),
        (outcomes) => outcomes.map(describeGateCacheOutcome).join(', ') || null,
      );
      /* An attempted restore can replace workspace files; the generate witness is then void. */
      const execution = await gates(
        input.generated && restored.every((outcome) => outcome.skipped)
          ? [input.generated]
          : [],
      );
      input.signal?.throwIfAborted();
      /*
       * The gates have passed, and the cache is an accelerator kept in the operator's home: a full
       * disk there, or another release of the project publishing the same entry at this moment,
       * costs the next run its warm start and never this release its verdict.
       */
      await measureSourceGate(
        input.operations,
        'gate-cache-save',
        () =>
          saveGateCaches({
            project: input.project,
            releaseRoot: input.workspace,
            stateRoot: input.stateRoot,
            runnerSha256: suite,
          }).then(
            () => null,
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          ),
        (failure) => (failure === null ? null : `not saved: ${failure}`),
      );
      return { execution, warm: restored.some((outcome) => outcome.hit) };
    },
    input.signal,
  );
  try {
    return await cached;
  } catch (error) {
    if (held || input.signal?.aborted) throw error;
    /* The state could not be held (a removal has its lock): the gates run cold, as before caches. */
    operatorLine(
      `→ gate caches not used: ${error instanceof Error ? error.message : String(error)}`,
    );
    return cold();
  }
}
