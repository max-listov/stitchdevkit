import { canonicalDigest } from '../../../src/canonical-json.ts';
import { gatedOutputsDigest } from '../artifact/gated-outputs.ts';
import type { ReleaseGateCommand } from '../contract/commands.ts';
import {
  FULL_PROJECT_GATE,
  partitionReleaseGates,
  partitionReleaseGatesByExecution,
  resolveReleaseGateBatches,
} from '../contract/commands.ts';
import { type RepositoryReleaseProject, repositoryHalf } from '../contract/project.ts';
import { RepositoryReleaseProjectSchema } from '../contract/project-validation.ts';
import {
  type ProjectRetiredHandoffTarget,
  withProjectRetiredHandoff,
} from '../deployment/project-retired-handoff.ts';
import type { ExecutedCommandWitness } from '../engine/command-satisfaction.ts';
import { batchReleaseGates } from './component-plan.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from './component-plan-contract.ts';
import { runGateWaves } from './gate-waves.ts';

/**
 * That these gate ids were executed, on this tree, by this process.
 *
 * The artifact receipt used to be built from `gates: string[]` handed in by
 * whoever was packing. Anyone could pass `['release:check']` without running
 * anything and receive a file the receiving node reads as proof — a receipt
 * that was structured, verified against the artifact digest, and evidence of
 * nothing. It is the same mistake as `mode: 'executed'` with an empty list,
 * one layer further out.
 *
 * A value cannot carry authority by its shape, because a shape can be written
 * out by hand. So this one carries it by provenance: the only way to hold one
 * is to have called the function that runs the gates, and `sealed()` is the
 * only reader of the set that says so. An object literal with the right fields
 * is refused, which is exactly the case that used to pass.
 */
export interface ExecutedGateEvidence {
  gates: readonly string[];
  /** The tree the gates ran against, so a receipt cannot be about other bytes. */
  projectRoot: string;
  completedAt: string;
  declarationDigest: string;
  /**
   * The outputs of the release plan the gates ran for and their bytes when the run ended
   * (`gatedOutputsDigest`), or null for a run without a plan. This is what an artifact packs:
   * these outputs, from `projectRoot`, with these bytes — one list, held by the evidence.
   */
  outputs: { readonly names: readonly string[]; readonly digest: string } | null;
}

const ENGINE_ISSUED = new WeakSet<ExecutedGateEvidence>();

/** Capture the declaration that will execute; caller mutation never changes issued proof. */
function captureGateInputs<
  T extends {
    project: RepositoryReleaseProject;
    plan?: ComponentReleasePlan | null;
    env?: Record<string, string | undefined>;
    alreadyExecuted?: readonly ExecutedCommandWitness[];
    completedGates?: readonly string[];
    excludedGates?: readonly string[];
    retiredDeploymentHandoff?: ProjectRetiredHandoffTarget;
  },
>(input: T): T {
  const retiredDeploymentHandoff =
    input.retiredDeploymentHandoff && typeof input.retiredDeploymentHandoff === 'object'
      ? {
          ...input.retiredDeploymentHandoff,
          ...('localLocation' in input.retiredDeploymentHandoff &&
          input.retiredDeploymentHandoff.localLocation
            ? { localLocation: { ...input.retiredDeploymentHandoff.localLocation } }
            : {}),
        }
      : input.retiredDeploymentHandoff;
  return {
    ...input,
    project: RepositoryReleaseProjectSchema.parse(repositoryHalf(input.project)),
    ...(input.plan ? { plan: ComponentReleasePlanSchema.parse(input.plan) } : {}),
    ...(input.env ? { env: { ...input.env } } : {}),
    ...(input.alreadyExecuted ? { alreadyExecuted: [...input.alreadyExecuted] } : {}),
    ...(input.completedGates ? { completedGates: [...input.completedGates] } : {}),
    ...(input.excludedGates ? { excludedGates: [...input.excludedGates] } : {}),
    ...(retiredDeploymentHandoff !== undefined ? { retiredDeploymentHandoff } : {}),
  };
}

export function releaseGateDeclarationDigest(project: RepositoryReleaseProject): string {
  return canonicalDigest(project.componentCommands?.gates ?? project.commands.gates);
}

async function seal(
  gates: readonly string[],
  projectRoot: string,
  project: RepositoryReleaseProject,
  plan: ComponentReleasePlan | null | undefined,
): Promise<ExecutedGateEvidence> {
  const names = plan ? Object.freeze([...new Set(plan.outputs)].sort()) : null;
  const evidence: ExecutedGateEvidence = Object.freeze({
    gates: Object.freeze([...gates]),
    projectRoot,
    completedAt: new Date().toISOString(),
    declarationDigest: releaseGateDeclarationDigest(project),
    outputs:
      names === null
        ? null
        : Object.freeze({ names, digest: await gatedOutputsDigest(projectRoot, names) }),
  });
  ENGINE_ISSUED.add(evidence);
  return evidence;
}

/** Whether this value was minted by a run of the gates rather than written down. */
export function sealed(evidence: ExecutedGateEvidence): boolean {
  return ENGINE_ISSUED.has(evidence);
}

/**
 * Run the gates and come back with the evidence, not with a list.
 *
 * `runReleaseGateBatches` still answers with ids because most callers only
 * report them. Anything that turns a claim into a durable receipt asks for
 * this instead.
 */
export async function executeReleaseGates(
  input: Omit<
    Parameters<typeof runReleaseGateBatches>[0],
    'alreadyExecuted' | 'completedGates'
  >,
): Promise<ExecutedGateEvidence> {
  if ('alreadyExecuted' in input || 'completedGates' in input) {
    throw new Error(
      'Public gate execution refuses unproven command or prerequisite claims',
    );
  }
  return executeOwnedReleaseGates(input);
}

/** Internal engine continuation; never exposed by the package export map. */
export async function executeOwnedReleaseGates(
  input: Parameters<typeof runReleaseGateBatches>[0],
): Promise<ExecutedGateEvidence> {
  const captured = captureGateInputs(input);
  return await seal(
    await runReleaseGateBatches(captured),
    captured.projectRoot,
    captured.project,
    captured.plan,
  );
}

export async function executeEveryReleaseGate(
  input: Parameters<typeof runEveryReleaseGate>[0],
): Promise<ExecutedGateEvidence> {
  if ('alreadyExecuted' in input || 'completedGates' in input) {
    throw new Error(
      'Public gate execution refuses unproven command or prerequisite claims',
    );
  }
  const captured = captureGateInputs(input);
  return await seal(
    await runEveryReleaseGate(captured),
    captured.projectRoot,
    captured.project,
    null,
  );
}

export async function runReleaseGateBatches(input: {
  project: RepositoryReleaseProject;
  projectRoot: string;
  plan?: ComponentReleasePlan | null;
  env?: Record<string, string | undefined>;
  alreadyExecuted?: readonly ExecutedCommandWitness[];
  disableBunAutoInstall?: boolean;
  /**
   * Which half of the gate set to run.
   *
   * Absent keeps the whole set, which is what a project that declares no
   * database-reading gate has anyway. `artifact` runs in prepare; `database`
   * runs once the stages that prepare the database have.
   */
  reading?: 'artifact' | 'database';
  /** Execute only the gates whose declaration belongs to this executor. */
  executing?: 'source' | 'target';
  /** Successful prerequisite ids from the same candidate's earlier execution phase. */
  completedGates?: readonly string[];
  /** Stops running and queued gates when an external abort fires. */
  signal?: AbortSignal;
  /**
   * Probe the target node for a verified retired-deployment handoff before running gates.
   * Omitted performs no node probe; `'bound'` (resolved from `devkit bind`), `'local'`, or an
   * explicit `{ mode: 'bound' | 'ssh' | 'local', ... }` target lets local `devkit verify --gate .`
   * gates pass while a deployment is retired without relaxing fail-closed behavior for active
   * deployments.
   */
  retiredDeploymentHandoff?: ProjectRetiredHandoffTarget;
}): Promise<string[]> {
  const batches = resolveReleaseGateBatches(
    input.project,
    input.plan,
    input.reading,
    input.executing,
  );
  if (batches.length === 0) return [];
  const selected = new Set(batches.flat().map((step) => step.command));
  const completed = new Set(input.completedGates ?? []);
  for (const [id, command] of Object.entries(
    input.project.componentCommands?.gates ?? {},
  )) {
    if (!selected.has(command)) continue;
    for (const dependency of command.dependsOn) {
      const prerequisite = input.project.componentCommands?.gates[dependency];
      if (prerequisite && selected.has(prerequisite)) continue;
      if (!completed.has(dependency)) {
        throw new Error(
          `Gate ${id} requires completed prerequisite ${dependency} from another phase`,
        );
      }
    }
  }
  await withProjectRetiredHandoff(
    {
      project: input.project,
      projectRoot: input.projectRoot,
      env: input.env,
      target: input.retiredDeploymentHandoff,
      signal: input.signal,
    },
    (gateEnv) =>
      runGateWaves({
        batches,
        projectRoot: input.projectRoot,
        projectId: input.project.id,
        ...(gateEnv ? { env: gateEnv } : {}),
        ...(input.alreadyExecuted ? { alreadyExecuted: input.alreadyExecuted } : {}),
        ...(input.disableBunAutoInstall ? { disableBunAutoInstall: true } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      }),
  );
  if (!input.plan) return [FULL_PROJECT_GATE];
  const readSelected = input.reading
    ? partitionReleaseGates(input.project, input.plan)[input.reading]
    : input.plan.gates;
  if (!input.executing) return readSelected;
  const executionSelected = new Set(
    partitionReleaseGatesByExecution(input.project, input.plan)[input.executing],
  );
  return readSelected.filter((id) => executionSelected.has(id));
}

/**
 * Run every gate the project knows, in dependency waves, and return their ids.
 *
 * This is what a transport run executes before it has a plan: the plan is
 * derived later on the same run, and evidence listing every component gate
 * covers whatever the plan selects. A project with a component graph gets its
 * component gates — not the monolithic `commands.gates`, which on a real
 * consumer also builds the applications and may read a database a hosted
 * runner does not have. A project without a graph runs the monolith and earns
 * the `project-gate` sentinel.
 */
export async function runEveryReleaseGate(input: {
  project: RepositoryReleaseProject;
  projectRoot: string;
  env?: Record<string, string | undefined>;
  excludedGates?: readonly string[];
  executing?: 'source' | 'target';
  /** Gates of the other half that already passed on this tree, which the selected ones may need. */
  completedGates?: readonly string[];
  disableBunAutoInstall?: boolean;
  signal?: AbortSignal;
  retiredDeploymentHandoff?: ProjectRetiredHandoffTarget;
}): Promise<string[]> {
  const definitions = input.project.componentCommands?.gates;
  if (!definitions) {
    if (input.excludedGates?.length) {
      throw new Error('A monolithic project gate cannot exclude component gates');
    }
    return runReleaseGateBatches(input);
  }
  const excluded = new Set(input.excludedGates ?? []);
  for (const id of excluded) {
    if (!definitions[id]) throw new Error(`Excluded gate is not declared: ${id}`);
  }
  const selectedDefinitions: Record<string, ReleaseGateCommand> = {};
  for (const [id, definition] of Object.entries(definitions)) {
    if (
      !excluded.has(id) &&
      (!input.executing || (definition.execution ?? 'target') === input.executing)
    )
      selectedDefinitions[id] = definition;
  }
  const completed = new Set(input.completedGates ?? []);
  for (const [id, definition] of Object.entries(selectedDefinitions)) {
    for (const dependency of definition.dependsOn) {
      if (!selectedDefinitions[dependency] && !completed.has(dependency))
        throw new Error(
          `Gate ${id} requires completed prerequisite ${dependency} from another phase`,
        );
    }
  }
  /* A completed prerequisite of the other half orders nothing here: it already passed. */
  const idBatches = batchReleaseGates(
    Object.keys(selectedDefinitions),
    Object.fromEntries(
      Object.entries(selectedDefinitions).map(([id, definition]) => [
        id,
        {
          ...definition,
          dependsOn: definition.dependsOn.filter(
            (dependency) => !completed.has(dependency),
          ),
        },
      ]),
    ),
  );
  input.signal?.throwIfAborted();
  if (idBatches.length === 0) return [];
  await withProjectRetiredHandoff(
    {
      project: input.project,
      projectRoot: input.projectRoot,
      env: input.env,
      target: input.retiredDeploymentHandoff,
      signal: input.signal,
    },
    (gateEnv) =>
      runGateWaves({
        batches: idBatches.map((batch) =>
          batch.map((id) => {
            const command = selectedDefinitions[id];
            if (!command) throw new Error(`Component gate command is unavailable: ${id}`);
            return {
              id,
              command,
              dependsOn: command.dependsOn,
              phase: command.phase,
              ...(command.retiredHandoff !== undefined
                ? { retiredHandoff: command.retiredHandoff }
                : {}),
            };
          }),
        ),
        projectRoot: input.projectRoot,
        projectId: input.project.id,
        ...(gateEnv ? { env: gateEnv } : {}),
        ...(input.disableBunAutoInstall ? { disableBunAutoInstall: true } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      }),
  );
  return idBatches.flat();
}
