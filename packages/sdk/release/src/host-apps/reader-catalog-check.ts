import { CommandBoundError, runFiniteCommand } from '../../../src/index.ts';

/** The candidate reader answers `--check-catalog` with an exit status alone. */
const CATALOG_CHECK_TIMEOUT_MS = 5_000;
const CATALOG_CHECK_MAX_OUTPUT_BYTES = 65_536;

/**
 * Asks the candidate reader whether it can read the node's catalog. A reader
 * that fails, outruns the time bound or answers beyond the output bound cannot
 * read it; a command that never started is a different failure and propagates.
 */
export async function checkReaderCatalog(
  executable: string,
  catalogFile: string,
): Promise<void> {
  const check = await runFiniteCommand({
    argv: [executable, '--check-catalog', catalogFile],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CATALOG_CHECK_MAX_OUTPUT_BYTES } },
    timeoutMs: CATALOG_CHECK_TIMEOUT_MS,
  }).catch((cause: unknown) => {
    if (cause instanceof CommandBoundError)
      throw new Error('installed-reader-catalog-incompatible', { cause });
    throw cause;
  });
  if (check.exitCode !== 0) throw new Error('installed-reader-catalog-incompatible');
}
