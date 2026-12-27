import {
  ambientEnvironmentWithoutInspector,
  runFiniteCommand,
} from '../../../src/command.ts';
import { CommandBoundError } from '../../../src/command-error.ts';
import {
  loadAdjustedTimeoutMs,
  type NodeLoadSnapshot,
} from '../node/update/load-budget.ts';

/** The candidate reader answers `--check-catalog` with an exit status alone. */
const CATALOG_CHECK_TIMEOUT_MS = 5_000;
const CATALOG_CHECK_TIMEOUT_MAX_MS = 30_000;
const CATALOG_CHECK_MAX_OUTPUT_BYTES = 65_536;

/**
 * Asks the candidate reader whether it can read the node's catalog. A reader
 * that fails, outruns the time bound or answers beyond the output bound cannot
 * read it; a command that never started is a different failure and propagates.
 */
export async function checkReaderCatalog(
  executable: string,
  catalogFile: string,
  options?: {
    sampleLoad?: () => NodeLoadSnapshot;
    run?: typeof runFiniteCommand;
  },
): Promise<void> {
  const timeoutMs = loadAdjustedTimeoutMs(CATALOG_CHECK_TIMEOUT_MS, {
    maxMs: CATALOG_CHECK_TIMEOUT_MAX_MS,
    ...(options?.sampleLoad ? { sample: options.sampleLoad() } : {}),
  });
  const check = await (options?.run ?? runFiniteCommand)({
    argv: [executable, '--check-catalog', catalogFile],
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CATALOG_CHECK_MAX_OUTPUT_BYTES } },
    timeoutMs,
  }).catch((cause: unknown) => {
    if (cause instanceof CommandBoundError)
      throw new Error('installed-reader-catalog-incompatible', { cause });
    throw cause;
  });
  if (check.exitCode !== 0) throw new Error('installed-reader-catalog-incompatible');
}
