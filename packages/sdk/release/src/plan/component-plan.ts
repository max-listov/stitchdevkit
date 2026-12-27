import { z } from 'zod';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { KebabIdentifierSchema } from '../contract/primitives.ts';
import { releaseProbeDependencyClosure } from '../release/probe-selection.ts';
import { componentDatabaseImpact } from './component-database-impact.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from './component-plan-contract.ts';
import {
  ComponentPublicationSchema,
  publicationOf,
  selectReleaseComponents,
} from './component-selection.ts';
import { matchesReleasePath } from './release-path-pattern.ts';

const ReleaseGatePhaseSchema = z.enum(['prepare', 'validate']);
/**
 * What a gate needs to exist before its verdict means anything.
 *
 * Gates were one undifferentiated set, so a test that checks the artifact and a
 * test that queries the product database were the same kind of thing to the
 * engine — and every one of them ran in `prepare`, which is before the stage
 * that applies the schema. On a database that is deliberately empty (a first
 * deployment, or a planned recreation) the data-dependent tests fail, and the
 * release never reaches the stage that would have made them pass. The loop is
 * not an accident: it follows from the order of the stages.
 *
 * Declaring the dependency is what lets the order be right. A gate that reads
 * the database runs after the stages that prepare it, on the same candidate,
 * and is recorded separately. It is not skipped — evidence with a quietly
 * skipped gate is the same defect as evidence claiming a run that did not
 * happen.
 */
/**
 * What a gate reads beyond its tree and toolchain. `database`: the target's database, so it runs
 * once that database is prepared. `network`: a service, an external database or a registry it
 * reaches at run time, so a green run of it stands for that run only and is never counted for
 * another release of the same tree. `version`: the number the release gives itself or its notes, so
 * a green run from before DevKit wrote them is not counted.
 */
export const GateReadsSchema = z.enum(['database', 'network', 'version']);

export const ReleaseGateDefinitionSchema = z
  .object({
    phase: ReleaseGatePhaseSchema,
    dependsOn: z.array(KebabIdentifierSchema),
    deferrable: z.boolean().optional(),
    /**
     * Where the gate's inputs exist.
     *
     * `target` is the safe default: a gate stays beside the build, environment
     * and data it may observe. `source` is an explicit promise that the verdict
     * depends only on the exact committed tree and declared toolchain, so a
     * direct transport may execute it once on its operator bench.
     */
    execution: z.enum(['source', 'target']).optional(),
    /**
     * Absent means "this gate checks the artifact", which is what every gate
     * written before this declaration meant. Optional rather than defaulted, like
     * `deferrable` above: a project literal that never mentions it stays a valid
     * project literal, and this change reaches nobody who did not ask for it.
     */
    reads: z.array(GateReadsSchema).optional(),
    /**
     * Whether a retired-deployment handoff materialized for the wave enters this gate's
     * environment. Absent (`'inherit'`) keeps existing behavior; `'omit'` strips it for
     * isolated test suites that must never inherit a live deployment's relocation handoff.
     */
    retiredHandoff: z.enum(['inherit', 'omit']).optional(),
  })
  .superRefine((definition, context) => {
    if (definition.execution === 'source' && definition.reads?.includes('database')) {
      context.addIssue({
        code: 'custom',
        path: ['execution'],
        message: 'a source gate cannot read the target database',
      });
    }
  });
export const ReleaseBuildDefinitionSchema = z.object({
  dependsOn: z.array(KebabIdentifierSchema).default([]),
});

const OutputPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !value.startsWith('/') && !value.split('/').includes('..'),
    'component output must stay inside the release root',
  );

const ReleaseComponentSchema = z.object({
  id: KebabIdentifierSchema,
  publication: ComponentPublicationSchema.optional(),
  runtimeInputs: z.array(z.string().min(1)).optional(),
  inputs: z.array(z.string().min(1)).min(1),
  dependencies: z.array(KebabIdentifierSchema).default([]),
  gates: z.array(z.string().min(1)).default([]),
  builds: z.array(z.string().min(1)).default([]),
  outputs: z.array(OutputPathSchema).default([]),
  processes: z.array(z.string().min(1)).default([]),
  probes: z.array(z.string().min(1)).default([]),
});

export const ComponentGraphSchema = z
  .object({
    schemaVersion: z.literal(2),
    ignoredPaths: z.array(z.string().min(1)).default([]),
    universalGates: z.array(z.string().min(1)).default([]),
    universalProbes: z.array(z.string().min(1)).min(1),
    databaseInputs: z.array(z.string().min(1)).default([]),
    components: z.array(ReleaseComponentSchema).min(1),
  })
  .superRefine((graph, context) => {
    const ids = new Set(graph.components.map((component) => component.id));
    if (ids.size !== graph.components.length) {
      context.addIssue({
        code: 'custom',
        path: ['components'],
        message: 'component ids must be unique',
      });
    }
    for (const component of graph.components) {
      for (const dependency of component.dependencies) {
        if (!ids.has(dependency)) {
          context.addIssue({
            code: 'custom',
            path: ['components', component.id, 'dependencies'],
            message: `unknown dependency: ${dependency}`,
          });
        }
      }
    }
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visit = (id: string): void => {
      if (visiting.has(id)) {
        context.addIssue({
          code: 'custom',
          path: ['components'],
          message: `component dependency cycle: ${id}`,
        });
        return;
      }
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dependency of graph.components.find((one) => one.id === id)
        ?.dependencies ?? [])
        visit(dependency);
      visiting.delete(id);
      visited.add(id);
    };
    for (const id of ids) visit(id);
    const processOwners = new Map<string, string>();
    for (const component of graph.components) {
      for (const process of component.processes) {
        const owner = processOwners.get(process);
        if (owner) {
          context.addIssue({
            code: 'custom',
            path: ['components', component.id, 'processes'],
            message: `process ${process} is already owned by component ${owner}`,
          });
        } else {
          processOwners.set(process, component.id);
        }
      }
    }
  });
export type ComponentGraph = z.infer<typeof ComponentGraphSchema>;

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

const gatePhaseRank: Record<z.infer<typeof ReleaseGatePhaseSchema>, number> = {
  prepare: 0,
  validate: 1,
};

export function orderReleaseGates(
  requestedIds: string[],
  definitionsInput: Record<string, z.input<typeof ReleaseGateDefinitionSchema>>,
): string[] {
  return batchReleaseGates(requestedIds, definitionsInput).flat();
}

/**
 * Resolve deterministic dependency waves. Gates inside one wave have no remaining
 * dependency edges and may execute concurrently; phases remain a hard barrier.
 */
export function batchReleaseGates(
  requestedIds: string[],
  definitionsInput: Record<string, z.input<typeof ReleaseGateDefinitionSchema>>,
): string[][] {
  const definitions = Object.fromEntries(
    Object.entries(definitionsInput).map(([id, definition]) => [
      KebabIdentifierSchema.parse(id),
      ReleaseGateDefinitionSchema.parse(definition),
    ]),
  );
  for (const [id, definition] of Object.entries(definitions)) {
    for (const dependency of definition.dependsOn) {
      const dependencyDefinition = definitions[dependency];
      if (!dependencyDefinition) {
        throw new Error(`Unknown gate dependency: ${id} → ${dependency}`);
      }
      if (gatePhaseRank[dependencyDefinition.phase] > gatePhaseRank[definition.phase]) {
        throw new Error(`Gate phase dependency is inverted: ${id} → ${dependency}`);
      }
    }
  }

  const selected = new Set<string>();
  const visit = (id: string): void => {
    const definition = definitions[id];
    if (!definition) throw new Error(`Unknown release gate: ${id}`);
    if (selected.has(id)) return;
    selected.add(id);
    for (const dependency of definition.dependsOn) visit(dependency);
  };
  for (const id of requestedIds) visit(id);

  const pending = new Set(selected);
  const batches: string[][] = [];
  while (pending.size > 0) {
    const ready = [...pending]
      .filter((id) => {
        const definition = definitions[id];
        if (!definition) throw new Error(`Unknown release gate: ${id}`);
        return definition.dependsOn.every((dependency) => !pending.has(dependency));
      })
      .sort((left, right) => {
        const leftDefinition = definitions[left];
        const rightDefinition = definitions[right];
        if (!leftDefinition || !rightDefinition) {
          throw new Error('Gate definition disappeared during ordering');
        }
        return (
          gatePhaseRank[leftDefinition.phase] - gatePhaseRank[rightDefinition.phase] ||
          left.localeCompare(right)
        );
      });
    const first = ready[0];
    if (!first) {
      throw new Error(`Gate dependency cycle: ${[...pending].sort().join(', ')}`);
    }
    const firstDefinition = definitions[first];
    if (!firstDefinition) throw new Error(`Unknown release gate: ${first}`);
    const batch = ready.filter((id) => definitions[id]?.phase === firstDefinition.phase);
    for (const id of batch) pending.delete(id);
    batches.push(batch);
  }
  return batches;
}

export function batchReleaseBuilds(
  requestedIds: string[],
  definitionsInput: Record<string, z.input<typeof ReleaseBuildDefinitionSchema>>,
): string[][] {
  const definitions = Object.fromEntries(
    Object.entries(definitionsInput).map(([id, definition]) => [
      KebabIdentifierSchema.parse(id),
      ReleaseBuildDefinitionSchema.parse(definition),
    ]),
  );
  const selected = new Set<string>();
  const visit = (id: string): void => {
    const definition = definitions[id];
    if (!definition) throw new Error(`Unknown release build: ${id}`);
    if (selected.has(id)) return;
    selected.add(id);
    for (const dependency of definition.dependsOn) visit(dependency);
  };
  for (const id of requestedIds) visit(id);

  const pending = new Set(selected);
  const batches: string[][] = [];
  while (pending.size > 0) {
    const ready = [...pending]
      .filter((id) => {
        const definition = definitions[id];
        if (!definition) throw new Error(`Unknown release build: ${id}`);
        return definition.dependsOn.every((dependency) => !pending.has(dependency));
      })
      .sort();
    if (ready.length === 0) {
      throw new Error(`Build dependency cycle: ${[...pending].sort().join(', ')}`);
    }
    for (const id of ready) pending.delete(id);
    batches.push(ready);
  }
  return batches;
}

export function planComponentRelease(input: {
  graph: z.input<typeof ComponentGraphSchema>;
  gateDefinitions: Record<string, z.input<typeof ReleaseGateDefinitionSchema>>;
  buildDefinitions?: Record<string, z.input<typeof ReleaseBuildDefinitionSchema>>;
  probeDefinitions?: readonly Pick<ReleaseProbe, 'id' | 'dependsOn'>[];
  changedPaths: string[];
  componentRuntimePaths?: Record<string, string[]>;
  adoptionPaths?: string[];
  controlPlanePaths?: string[];
  releaseMetadataPaths?: string[];
  forceFull?: boolean;
  requestedComponents?: string[];
  /** Retained components rebuilt because their outputs saw another environment file. */
  environmentRebuilds?: string[];
}): ComponentReleasePlan {
  if (Object.hasOwn(input, 'intent'))
    throw new Error(
      'component-selection-refused: removed intent; use requestedComponents',
    );
  const graph = ComponentGraphSchema.parse(input.graph);
  const selectProbes = (ids: string[]) =>
    input.probeDefinitions
      ? releaseProbeDependencyClosure(ids, input.probeDefinitions)
      : unique(ids);
  orderReleaseGates(Object.keys(input.gateDefinitions), input.gateDefinitions);
  const effectivePaths = unique(
    input.changedPaths.filter(
      (pathname) => !matchesReleasePath(pathname, graph.ignoredPaths),
    ),
  );
  const adoptionPaths = unique(
    (input.adoptionPaths ?? []).filter((pathname) => effectivePaths.includes(pathname)),
  );
  const controlPlanePaths = unique(
    (input.controlPlanePaths ?? []).filter((pathname) =>
      effectivePaths.includes(pathname),
    ),
  );
  const releaseMetadataPaths = unique(
    (input.releaseMetadataPaths ?? []).filter((pathname) =>
      effectivePaths.includes(pathname),
    ),
  );
  const runtimePaths = unique([
    ...effectivePaths.filter(
      (pathname) =>
        !adoptionPaths.includes(pathname) &&
        ((!controlPlanePaths.includes(pathname) &&
          !releaseMetadataPaths.includes(pathname)) ||
          graph.components.some((one) =>
            matchesReleasePath(pathname, one.runtimeInputs ?? []),
          )),
    ),
    ...Object.values(input.componentRuntimePaths ?? {}).flat(),
  ]);
  const { unknown, ...selection } = selectReleaseComponents({
    graph,
    runtimePaths,
    componentRuntimePaths: input.componentRuntimePaths,
    requestedComponents: input.requestedComponents,
    forceFull: input.forceFull,
    ...(input.environmentRebuilds ? { rebuild: input.environmentRebuilds } : {}),
  });
  const environmentOnly =
    runtimePaths.length === 0 && (input.environmentRebuilds ?? []).length > 0;
  const allIds = graph.components
    .filter(
      (one) => publicationOf(one).enabled && publicationOf(one).kind === 'application',
    )
    .map((one) => one.id);
  const processOutputEntries: Array<[string, string[]]> = [];
  for (const component of graph.components) {
    if (!publicationOf(component).enabled) continue;
    for (const process of component.processes) {
      processOutputEntries.push([process, unique(component.outputs)]);
    }
  }
  processOutputEntries.sort(([left], [right]) => left.localeCompare(right));
  const processOutputs = Object.fromEntries(processOutputEntries);
  const disabledProcesses = unique(
    graph.components
      .filter((one) => !publicationOf(one).enabled)
      .flatMap((one) => one.processes),
  );
  if (
    runtimePaths.length === 0 &&
    !environmentOnly &&
    !input.forceFull &&
    !input.requestedComponents
  ) {
    return ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'no-op',
      selection: {
        ...selection,
        liveMutations: { processes: [], database: false, content: [], channels: [] },
      },
      reason:
        adoptionPaths.length > 0
          ? 'devkit-tooling-only: the DevKit update left the runtime graph (stitchdevkit/runtime, stitchdevkit/release-transition and what they import) as it was'
          : 'no runtime-impacting paths remain after classification',
      changedPaths: effectivePaths,
      adoptionPaths,
      controlPlanePaths,
      ...(releaseMetadataPaths.length > 0 ? { releaseMetadataPaths } : {}),
      components: [],
      gates: [],
      deferrableGates: [],
      builds: [],
      outputs: [],
      reusedOutputs: [],
      processes: [],
      processOutputs,
      disabledProcesses,
      probes: selectProbes(graph.universalProbes),
      databaseImpact: false,
    });
  }

  const full = selection.published.length === allIds.length && allIds.length > 0;
  const selectedIds = selection.published;
  const selected = graph.components.filter((one) => selectedIds.includes(one.id));
  const checked = graph.components.filter((one) => selection.checks.includes(one.id));
  const databaseImpact = componentDatabaseImpact({
    graph,
    published: selectedIds,
    runtimePaths,
    componentRuntimePaths: input.componentRuntimePaths,
    unknown,
  });
  const processes = unique(selected.flatMap((one) => one.processes));
  const requestedBuilds = unique(selected.flatMap((component) => component.builds));
  const builds = input.buildDefinitions
    ? unique(batchReleaseBuilds(requestedBuilds, input.buildDefinitions).flat())
    : requestedBuilds;
  const gates = orderReleaseGates(
    [...graph.universalGates, ...checked.flatMap((component) => component.gates)],
    input.gateDefinitions,
  );
  return ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: full ? 'full' : 'selective',
    selection: {
      ...selection,
      liveMutations: { processes, database: databaseImpact, content: [], channels: [] },
    },
    reason: input.forceFull
      ? 'forced full release'
      : unknown
        ? 'an unclassified path requires a fail-closed full release'
        : input.requestedComponents
          ? 'explicit components are the strict publication set'
          : environmentOnly
            ? 'no input changed; the environment file changed since the builds the release would reuse'
            : 'component inputs and transitive dependents determine the release',
    changedPaths: effectivePaths,
    adoptionPaths,
    controlPlanePaths,
    ...(releaseMetadataPaths.length > 0 ? { releaseMetadataPaths } : {}),
    components: unique(selectedIds),
    gates,
    deferrableGates: gates
      .filter(
        (gate) =>
          ReleaseGateDefinitionSchema.parse(input.gateDefinitions[gate]).deferrable ===
          true,
      )
      .sort(),
    builds,
    outputs: unique(selected.flatMap((component) => component.outputs)),
    reusedOutputs: unique(
      graph.components
        .filter((component) => selection.retained.includes(component.id))
        .flatMap((component) => component.outputs),
    ),
    processes,
    processOutputs,
    disabledProcesses,
    probes: selectProbes([
      ...graph.universalProbes,
      ...selected.flatMap((component) => component.probes),
    ]),
    databaseImpact,
  });
}

/**
 * Source gates whose dependency would not run beside them.
 *
 * A source gate runs in a fresh clone on the operator bench, and only source gates
 * run there; the target half runs later on the node. So a source gate that depends
 * on a target gate starts in a clone where its dependency never ran — a typecheck
 * before the client it imports was generated — and fails for a reason that reads
 * like a defect in the code. Refused where it is declared instead.
 */
export function sourceGateDependencyProblems(
  definitions: Record<string, { execution?: 'source' | 'target'; dependsOn: string[] }>,
): string[] {
  const problems: string[] = [];
  for (const [id, definition] of Object.entries(definitions)) {
    if (definition.execution !== 'source') continue;
    for (const dependency of definition.dependsOn) {
      if (definitions[dependency]?.execution !== 'source')
        problems.push(
          `source gate ${id} depends on ${dependency}, which does not run on the source bench`,
        );
    }
  }
  return problems;
}
