/**
 * Every value reachable from a failure through `cause` and an `AggregateError`'s
 * members, root first, each object once.
 *
 * A failure is a tree — a stage wrapper carries the answer as `cause`, a
 * parallel activation puts its refusals in `errors` — and every reader of one
 * (an operator's line, a durable record, a "was this the candidate proof"
 * question) must walk it the same way: a cycle never loops, and a missing
 * branch is never a reason a failure cannot be reported. `maxDepth` counts
 * levels below the root. An undefined `cause` is no branch; `null` and strings
 * are values. The walk keeps its own stack, so a chain thousands deep costs its
 * length and not the call stack.
 */
export function* causeTree(
  root: unknown,
  maxDepth = Number.POSITIVE_INFINITY,
  seen = new Set<unknown>(),
): Generator<unknown> {
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value, depth } = next;
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) continue;
      seen.add(value);
    }
    yield value;
    if (!(value instanceof Error) || depth >= maxDepth) continue;
    const branches: unknown[] = value instanceof AggregateError ? [...value.errors] : [];
    if (value.cause !== undefined) branches.push(value.cause);
    for (let index = branches.length - 1; index >= 0; index -= 1)
      pending.push({ value: branches[index], depth: depth + 1 });
  }
}
