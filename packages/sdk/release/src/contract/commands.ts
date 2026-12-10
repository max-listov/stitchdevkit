import type { z } from 'zod';
import {
  batchReleaseBuilds,
  batchReleaseGates,
  ReleaseBuildDefinitionSchema,
  ReleaseGateDefinitionSchema,
} from '../plan/component-plan.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import { type ReleaseCommand, ReleaseCommandSchema } from './command-schema.ts';
import type { ReleaseProject, RepositoryReleaseProject } from './project.ts';

export const ReleaseGateCommandSchema = ReleaseCommandSchema.extend(
  ReleaseGateDefinitionSchema.shape,
);
export type ReleaseGateCommand = z.infer<typeof ReleaseGateCommandSchema>;
export const ReleaseBuildCommandSchema = ReleaseCommandSchema.extend(
  ReleaseBuildDefinitionSchema.shape,
);
export type ReleaseBuildCommand = z.infer<typeof ReleaseBuildCommandSchema>;

/**
 * Which of a plan's gates read the database, and which only read the artifact.
 *
 * The split exists because the two answer different questions at different
 * moments. An artifact gate is meaningful the instant the candidate is built; a
 * gate that queries the product database is meaningless until the schema is
 * applied, and on a deliberately empty database it does not merely fail — it
 * fails *before* the stage that would have made it pass, so the release can
 * never reach it. That loop follows from the order of the stages, not from any
 * one gate.
 *
 * A project that declares nothing has no database gates, which is exactly what
 * every project written before this declaration meant.
 */
export function partitionReleaseGates(
  project: RepositoryReleaseProject,
  plan?: ComponentReleasePlan | null,
): { artifact: string[]; database: string[] } {
  const definitions = project.componentCommands?.gates;
  if (!plan || !definitions) return { artifact: plan?.gates ?? [], database: [] };
  const artifact: string[] = [];
  const database: string[] = [];
  for (const id of plan.gates) {
    const definition = definitions[id];
    if (!definition) throw new Error(`Component gate command is unavailable: ${id}`);
    (definition.reads?.includes('database') ? database : artifact).push(id);
  }
  return { artifact, database };
}

export function partitionReleaseGatesByExecution(
  project: RepositoryReleaseProject,
  plan?: ComponentReleasePlan | null,
): { source: string[]; target: string[] } {
  const definitions = project.componentCommands?.gates;
  if (!plan || !definitions) return { source: [], target: plan?.gates ?? [] };
  const source: string[] = [];
  const target: string[] = [];
  for (const id of plan.gates) {
    const definition = definitions[id];
    if (!definition) throw new Error(`Component gate command is unavailable: ${id}`);
    (definition.execution === 'source' ? source : target).push(id);
  }
  return { source, target };
}

/**
 * The gate id naming a run of the monolithic `commands.gates` command. A full
 * project gate covers any component plan, which is why transport evidence that
 * lists it is accepted for every release.
 */
export const FULL_PROJECT_GATE = 'project-gate';

/**
 * One gate of a wave: the id it is declared and reported under, what it runs, and what it waits
 * for. The wave is where the gate is reported; when it starts is decided by `dependsOn` and `phase`.
 */
export interface ReleaseGateStep {
  id: string;
  command: ReleaseCommand;
  dependsOn: readonly string[];
  phase: 'prepare' | 'validate';
  retiredHandoff?: 'inherit' | 'omit';
}

export function resolveReleaseGateBatches(
  project: RepositoryReleaseProject,
  plan?: ComponentReleasePlan | null,
  /** Which half of the split to resolve; absent means every gate the plan names. */
  reading?: 'artifact' | 'database',
  executing?: 'source' | 'target',
): ReleaseGateStep[][] {
  if (!plan)
    return executing === 'source'
      ? []
      : [
          [
            {
              id: FULL_PROJECT_GATE,
              command: project.commands.gates,
              dependsOn: [],
              phase: 'validate',
            },
          ],
        ];
  const definitions = project.componentCommands?.gates;
  if (!definitions) throw new Error('Component gate commands are unavailable');
  const byRead = reading ? partitionReleaseGates(project, plan)[reading] : plan.gates;
  const byExecution = executing
    ? new Set(partitionReleaseGatesByExecution(project, plan)[executing])
    : null;
  const selected = byExecution ? byRead.filter((id) => byExecution.has(id)) : byRead;
  if (selected.length === 0) return [];
  const batches = batchReleaseGates(plan.gates, definitions);
  const ordered = batches.flat();
  if (
    ordered.length !== plan.gates.length ||
    ordered.some((id, index) => id !== plan.gates[index])
  ) {
    throw new Error('Component gate plan order differs from its dependency graph');
  }
  const selection = new Set(selected);
  return batches
    .map((batch) => batch.filter((id) => selection.has(id)))
    .filter((batch) => batch.length > 0)
    .map((batch) =>
      batch.map((id) => {
        const command = definitions[id];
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
    );
}

export function resolveReleaseBuildBatches(
  project: ReleaseProject,
  plan?: ComponentReleasePlan | null,
): ReleaseCommand[][] {
  if (!plan) return [[project.commands.build]];
  const definitions = project.componentCommands?.builds;
  if (!definitions) throw new Error('Component build commands are unavailable');
  const batches = batchReleaseBuilds(plan.builds, definitions);
  const resolved = batches.flat().sort();
  if (
    resolved.length !== plan.builds.length ||
    resolved.some((id, index) => id !== [...plan.builds].sort()[index])
  ) {
    throw new Error('Component build plan differs from its dependency graph');
  }
  return batches.map((batch) =>
    batch.map((id) => {
      const command = definitions[id];
      if (!command) throw new Error(`Component build command is unavailable: ${id}`);
      return command;
    }),
  );
}
