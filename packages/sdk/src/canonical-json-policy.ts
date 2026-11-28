/** One whole-value policy, also applied cumulatively by cooperative index encoding. */
export const CANONICAL_JSON_LIMITS = Object.freeze({
  maxBytes: 64 * 1024 * 1024,
  maxNodes: 1_000_000,
  maxDepth: 100,
});
