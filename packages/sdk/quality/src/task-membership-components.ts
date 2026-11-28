/** Strongly connected membership components in O(vertices + edges), without recursion. */
export function membershipComponents(
  edges: readonly { source: string; target: string }[],
): Map<string, number> {
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const add = (index: Map<string, string[]>, source: string, target: string) => {
    const targets = index.get(source);
    if (targets) targets.push(target);
    else index.set(source, [target]);
    if (!index.has(target)) index.set(target, []);
  };
  for (const edge of edges) {
    add(parents, edge.source, edge.target);
    add(children, edge.target, edge.source);
  }
  const visited = new Set<string>();
  const finished: string[] = [];
  for (const node of parents.keys()) {
    if (visited.has(node)) continue;
    const pending = [{ node, exiting: false }];
    while (pending.length > 0) {
      const next = pending.pop();
      if (!next) continue;
      if (next.exiting) {
        finished.push(next.node);
        continue;
      }
      if (visited.has(next.node)) continue;
      visited.add(next.node);
      pending.push({ node: next.node, exiting: true });
      for (const parent of parents.get(next.node) ?? []) {
        if (!visited.has(parent)) pending.push({ node: parent, exiting: false });
      }
    }
  }
  const components = new Map<string, number>();
  let component = 0;
  while (finished.length > 0) {
    const node = finished.pop();
    if (node === undefined || components.has(node)) continue;
    components.set(node, component);
    const pending = [node];
    while (pending.length > 0) {
      const next = pending.pop();
      if (next === undefined) continue;
      for (const child of children.get(next) ?? []) {
        if (components.has(child)) continue;
        components.set(child, component);
        pending.push(child);
      }
    }
    component += 1;
  }
  return components;
}
