import type { ComponentGraph } from '../plan/component-plan.ts';
import { managedApplicationGates } from './managed-application-gates.ts';
import type { RepositoryReleaseProject } from './project.ts';

type ComponentCommands = NonNullable<RepositoryReleaseProject['componentCommands']>;

/**
 * The graph a per-role managed application releases with, whoever wrote it.
 *
 * The application's own gates run once per release as universal gates in per-role mode
 * (`managedApplicationGates`). `defineManagedApplicationRelease` puts them there in the graph it
 * derives; a project that hands its own graph to the deploy config is held to the same duty, so
 * they are added to that graph's universal gates rather than refused as unreached. A graph that
 * already names one, as a universal gate or as a component's, keeps it where it stands.
 */
export function withManagedApplicationGates(
  graph: ComponentGraph,
  project: RepositoryReleaseProject,
): ComponentGraph {
  const declaration = project.managedApplicationRuntime;
  if (!declaration || !project.managedApplicationComponents) return graph;
  const named = new Set([
    ...graph.universalGates,
    ...graph.components.flatMap((component) => component.gates),
  ]);
  const missing = managedApplicationGates(declaration)
    .map((gate) => gate.id)
    .filter((id) => !named.has(id));
  if (missing.length === 0) return graph;
  return { ...graph, universalGates: [...graph.universalGates, ...missing].sort() };
}

/** The ids `roots` reach through `dependsOn`, the closure a release plan runs. */
function reachedThroughDependencies(
  roots: ReadonlySet<string>,
  definitions: Readonly<Record<string, { dependsOn?: readonly string[] | undefined }>>,
): Set<string> {
  const reached = new Set<string>();
  const visit = (id: string): void => {
    if (reached.has(id)) return;
    reached.add(id);
    for (const dependency of definitions[id]?.dependsOn ?? []) visit(dependency);
  };
  for (const id of roots) visit(id);
  return reached;
}

/**
 * Every component command is one the graph reaches. `devkit-release check` runs every declared
 * gate, while a release runs only what its plan selects from the graph, so a gate the graph never
 * reaches would pass `check` and be skipped by every release, and a build it never reaches would
 * be declared and never built.
 */
export function assertEveryCommandIsReached(
  commands: ComponentCommands,
  graphGates: ReadonlySet<string>,
  graphBuilds: ReadonlySet<string>,
): void {
  const reachedGates = reachedThroughDependencies(graphGates, commands.gates);
  for (const id of Object.keys(commands.gates)) {
    if (!reachedGates.has(id))
      throw new Error(
        `Component gate ${id} is declared but no component or universal gate reaches it, so no release would run it: add ${id} to componentGraph.universalGates or to the gates of the component it checks, or remove it from componentCommands.gates`,
      );
  }
  const reachedBuilds = reachedThroughDependencies(graphBuilds, commands.builds);
  for (const id of Object.keys(commands.builds)) {
    if (!reachedBuilds.has(id))
      throw new Error(
        `Component build ${id} is declared but no component builds it, so no release would run it: add ${id} to the builds of the component it produces, or remove it from componentCommands.builds`,
      );
  }
}

/**
 * No two gates of one release run the same command. The same executable and arguments in the
 * same directory, executed on the same side, is one piece of work; under two ids a release does
 * it twice. The side is part of the identity because a source gate and a target gate run on
 * different machines against different trees.
 */
export function assertNoGateRunsTwice(commands: ComponentCommands): void {
  const byIdentity = new Map<string, string>();
  for (const [id, gate] of Object.entries(commands.gates).sort(([left], [right]) =>
    left < right ? -1 : 1,
  )) {
    const cwd = gate.cwd ?? '.';
    const identity = JSON.stringify([
      gate.executable,
      gate.args,
      cwd,
      gate.execution ?? 'target',
    ]);
    const first = byIdentity.get(identity);
    if (first !== undefined)
      throw new Error(
        `Component gates ${first} and ${id} run the same command (${[gate.executable, ...gate.args].join(' ')} in ${cwd}), so a release would do that work twice: keep one of them and remove the other`,
      );
    byIdentity.set(identity, id);
  }
}
