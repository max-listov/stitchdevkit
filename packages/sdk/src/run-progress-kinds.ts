/** The list as its literal tuple: `z.enum` and `openEnum` both take a non-empty tuple. */
function kinds<const Kinds extends readonly [string, ...string[]]>(values: Kinds): Kinds {
  return values;
}

/**
 * What a run on a node is for. A plain list, so a browser-safe contract that names a run's kind
 * (`release/src/contract/node-memory-pause-contract.ts`) reads the same values the run records
 * (`RunProgressKindSchema`) without importing the process observation they come with.
 */
export const RUN_PROGRESS_KINDS = kinds([
  'quality',
  'gate',
  'verify',
  'release',
  'build',
  'test',
  'acceptance',
  /* Waiting for something that happens elsewhere. It has a deadline and takes no run place. */
  'wait',
]);
