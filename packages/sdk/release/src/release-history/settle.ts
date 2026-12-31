import { loadOnDemand } from '../../../src/load-on-demand.ts';
import type { SettledReleases } from '../transports/launched-release.ts';
import { releaseHistoryRoot } from './read.ts';
import { readOpenReleaseCopies } from './store.ts';

const PASS_EVERY_MS = 60_000;

/** Ask the other machines for the releases launched here whose end was not heard; nothing is loaded for none. */
export async function settleOpenReleases(
  input: { root?: string; all?: boolean } = {},
): Promise<SettledReleases> {
  const root = input.root ?? releaseHistoryRoot();
  if ((await readOpenReleaseCopies(root)).length === 0)
    return { open: 0, settled: 0, unanswered: [] };
  // load-on-demand: a machine that waits for no release never loads the way to another one.
  const { settleLaunchedReleases } = await loadOnDemand(
    () => import('../transports/launched-release.ts'),
  );
  return await settleLaunchedReleases({ ...input, root });
}

/** Go on settling them for as long as `lifetime` lasts. A pass that failed is said and the next one is made. */
export function settleReleasesWhile(
  lifetime: AbortSignal,
  settle: () => Promise<unknown>,
  options: { everyMs?: number; report?: (line: string) => void } = {},
): void {
  const everyMs = options.everyMs ?? PASS_EVERY_MS;
  const report = options.report ?? ((line: string) => console.error(line));
  let timer: ReturnType<typeof setTimeout> | null = null;
  const next = (): void => {
    if (lifetime.aborted) return;
    timer = setTimeout(() => {
      settle()
        .catch((error: unknown) =>
          report(
            `release-history-not-settled: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        .finally(next);
    }, everyMs);
    timer.unref();
  };
  lifetime.addEventListener(
    'abort',
    () => {
      if (timer !== null) clearTimeout(timer);
    },
    { once: true },
  );
  next();
}
