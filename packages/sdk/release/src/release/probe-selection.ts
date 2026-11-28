import type { ReleaseProbe } from '../contract/adapters.ts';

/** Probe prerequisites run without widening the selected build/process set. */
export function releaseProbeDependencyClosure(
  selected: readonly string[],
  probes: readonly Pick<ReleaseProbe, 'id' | 'dependsOn'>[],
): string[] {
  const definitions = new Map(probes.map((probe) => [probe.id, probe]));
  if (definitions.size !== probes.length) throw new Error('Duplicate release probe');
  const completed = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    if (completed.has(id)) return;
    if (visiting.has(id)) throw new Error(`Release probe dependency cycle: ${id}`);
    const probe = definitions.get(id);
    if (!probe) throw new Error(`Unknown release probe: ${id}`);
    visiting.add(id);
    for (const dependency of probe.dependsOn ?? []) visit(dependency);
    visiting.delete(id);
    completed.add(id);
  };
  for (const id of selected) visit(id);
  return [...completed].sort();
}
