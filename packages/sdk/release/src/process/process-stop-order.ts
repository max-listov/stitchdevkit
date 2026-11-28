/** A dependent stops before the services it needs for its final drain. */
export interface ProcessDependency {
  name: string;
  dependsOn?: readonly string[];
}

export class ProcessStopOrderError extends Error {
  constructor(
    readonly code: 'missing-dependency' | 'dependency-cycle' | 'retained-dependent',
    readonly processes: string[],
  ) {
    super(`process-stop-${code}: ${processes.join(' -> ')}`);
    this.name = 'ProcessStopOrderError';
  }
}

/** Checks the entire declaration, including paths through retained processes. */
export function processStopWaves(
  processes: readonly ProcessDependency[],
  stopping: ReadonlySet<string>,
  running?: ReadonlySet<string>,
): string[][] {
  const graph = new Map(
    processes.map((process) => [process.name, process.dependsOn ?? []]),
  );
  for (const [name, dependencies] of graph) {
    for (const dependency of dependencies) {
      if (!graph.has(dependency))
        throw new ProcessStopOrderError('missing-dependency', [name, dependency]);
    }
  }
  const visited = new Set<string>();
  const visiting: string[] = [];
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    const cycle = visiting.indexOf(name);
    if (cycle >= 0)
      throw new ProcessStopOrderError('dependency-cycle', [
        ...visiting.slice(cycle),
        name,
      ]);
    visiting.push(name);
    for (const dependency of graph.get(name) ?? []) visit(dependency);
    visiting.pop();
    visited.add(name);
  };
  for (const name of graph.keys()) visit(name);
  for (const name of stopping) {
    if (!graph.has(name)) throw new ProcessStopOrderError('missing-dependency', [name]);
  }
  for (const [name, dependencies] of graph) {
    if (stopping.has(name) || (running && !running.has(name))) continue;
    for (const dependency of dependencies) {
      if (stopping.has(dependency))
        throw new ProcessStopOrderError('retained-dependent', [name, dependency]);
    }
  }
  const remaining = new Set(stopping);
  const waves: string[][] = [];
  while (remaining.size > 0) {
    const needed = new Set(
      [...remaining].flatMap((name) => [...(graph.get(name) ?? [])]),
    );
    const wave = [...remaining].filter((name) => !needed.has(name)).sort();
    if (wave.length === 0)
      throw new ProcessStopOrderError('dependency-cycle', [...remaining].sort());
    waves.push(wave);
    for (const name of wave) remaining.delete(name);
  }
  return waves;
}
