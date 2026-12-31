/**
 * The runtime switches the resident reader starts with, on every platform that installs it.
 *
 * Bun runs a garbage collection on a timer whether or not the heap grew since the last one. The
 * resident answers small reads all day and allocates little between them, so the timer was most of
 * what it spent: measured on a Linux node under its usual polling (2026-12-18, three minutes after
 * five of warm-up, the same build), 3.67% of a core with the timer and 1.86% without it, at the
 * same resident memory (233 and 237 MB). Collections still run when the heap grows; only the clock
 * stops starting them.
 *
 * Bun's mimalloc v3 allocator also spawns a `mi-scavenger` background thread that wakes every
 * 100 ms to scan arena bitmaps for purgeable holes (~0.55% of a core continuously under idle
 * polling). Disabling only the periodic scavenger thread (`MIMALLOC_SCAVENGER=0`) leaves normal
 * allocator purging (`purge_delay` and `purge_decommits`) intact so RSS stays bounded without the
 * background polling loop. Both switches are read at process start.
 */
export const RESIDENT_RUNTIME_ENVIRONMENT: Readonly<Record<string, string>> = {
  BUN_GC_TIMER_DISABLE: '1',
  MIMALLOC_SCAVENGER: '0',
};

/**
 * Take the switches out of the environment once this process has read them: they fit a reader that lives for
 * weeks, and a program it starts does a job and ends.
 */
export function forgetResidentRuntimeEnvironment(
  environment: Record<string, string | undefined>,
): void {
  for (const [name, value] of Object.entries(RESIDENT_RUNTIME_ENVIRONMENT))
    if (environment[name] === value) delete environment[name];
}
