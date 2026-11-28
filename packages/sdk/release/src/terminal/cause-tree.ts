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
 * are values.
 */
export function* causeTree(
  root: unknown,
  maxDepth = Number.POSITIVE_INFINITY,
  seen = new Set<unknown>(),
): Generator<unknown> {
  if (typeof root === 'object' && root !== null) {
    if (seen.has(root)) return;
    seen.add(root);
  }
  yield root;
  if (!(root instanceof Error) || maxDepth <= 0) return;
  const branches: unknown[] = root instanceof AggregateError ? [...root.errors] : [];
  if (root.cause !== undefined) branches.push(root.cause);
  for (const branch of branches) yield* causeTree(branch, maxDepth - 1, seen);
}
