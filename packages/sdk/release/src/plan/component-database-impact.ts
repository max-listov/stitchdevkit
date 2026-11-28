import type { ComponentGraph } from './component-plan.ts';
import { publicationOf } from './component-selection.ts';

/** Changed shared schema inputs belong to their publishing consumers, not every checked node. */
export function componentDatabaseImpact(input: {
  graph: ComponentGraph;
  published: string[];
  runtimePaths: string[];
  componentRuntimePaths?: Record<string, string[]>;
  unknown: boolean;
}): boolean {
  if (input.published.length === 0 || input.graph.databaseInputs.length === 0)
    return false;
  if (input.unknown) return true;
  const databaseInputs = input.graph.databaseInputs.map(
    (pattern) => new Bun.Glob(pattern),
  );
  const byId = new Map(input.graph.components.map((one) => [one.id, one]));
  const published = new Set(input.published);
  for (const id of input.published) {
    const owned = new Set<string>();
    const visit = (providerId: string): void => {
      if (owned.has(providerId)) return;
      const provider = byId.get(providerId);
      if (!provider || !publicationOf(provider).enabled) return;
      if (publicationOf(provider).kind === 'application' && !published.has(providerId))
        return;
      owned.add(providerId);
      for (const dependency of provider.dependencies) visit(dependency);
    };
    visit(id);
    const owners = [...owned].flatMap((providerId) =>
      (byId.get(providerId)?.inputs ?? []).map((pattern) => new Bun.Glob(pattern)),
    );
    const paths = input.componentRuntimePaths?.[id] ?? input.runtimePaths;
    if (
      paths.some(
        (pathname) =>
          databaseInputs.some((pattern) => pattern.match(pathname)) &&
          owners.some((pattern) => pattern.match(pathname)),
      )
    )
      return true;
  }
  return false;
}
