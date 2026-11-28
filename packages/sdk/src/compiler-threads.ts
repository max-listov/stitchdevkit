/** The variable a host sets when it is already full and the compiler must not fan out across it. */
export const COMPILER_THREADS_ENVIRONMENT = 'DEVKIT_COMPILER_THREADS';

/**
 * The compiler flags that follow from the host's declaration.
 *
 * The native compiler checks a project on several threads, and each thread re-derives what the
 * others derived: one library emit costs about 19 CPU-seconds in 3.4 s that way and about 9.5 in
 * 6 s with `--singleThreaded`. An idle machine is served by the default. A host that runs many
 * compilations at once (the gate runs eight workers, each of which compiles) is served by `one`,
 * because there the CPU is the scarce thing and the latency of one emit is not.
 *
 * The JavaScript is the same bytes either way, and each mode is the same bytes as itself on every
 * run. The declarations are not: the compiler orders the members of an inferred union by the order
 * it met the types, so five of the 2173 files of the library print the same type in another order.
 * A run that compares archives with one another therefore uses one mode from its first pack to its
 * last. Nothing that is published is built under `one`; the release builds with the default.
 *
 * Unset or `all` leaves the compiler's own choice. Any other value is refused, not read as the
 * default: a misspelt `one` that silently turned into `all` would restore the cost it was set to
 * remove and no run would say so.
 */
export function compilerThreadArguments(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): string[] {
  const requested = environment[COMPILER_THREADS_ENVIRONMENT];
  if (requested === undefined || requested === '' || requested === 'all') return [];
  if (requested === 'one') return ['--singleThreaded'];
  throw new Error(
    `compiler-threads-invalid: ${COMPILER_THREADS_ENVIRONMENT} is "${requested}"; it is "all" or "one"`,
  );
}
