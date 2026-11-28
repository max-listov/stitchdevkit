/*
 * What `pm2 delete` says when the name it was given is not a process it manages.
 *
 * PM2 reports that on stderr (`[PM2][ERROR] Process or Namespace <name> not found`, or
 * `... doesn't exist` in older releases) and exits non-zero, exactly as it does for a real
 * refusal such as a daemon it cannot reach. The two must be told apart because stopping a
 * process that is already gone is the goal, not a failure. This is the only place that
 * reads that text.
 */

type Pm2DeleteFailure = 'process-unknown';

/** `process-unknown` when PM2 says it has no such process or namespace; `null` for any other failure. */
export function parsePm2DeleteFailure(stderr: string): Pm2DeleteFailure | null {
  return /\bnot found\b|doesn't exist/i.test(stderr) ? 'process-unknown' : null;
}

/**
 * The process list `pm2 jlist` printed. A daemon that was not running yet is spawned by the
 * same command, and PM2 then prints its `[PM2] Spawning PM2 daemon…` lines on stdout before the
 * list: a parser of the whole output read the banner and called the inventory unavailable on
 * the first call and fine on the second. The list is the last line that is a JSON array.
 */
export function parsePm2Jlist(stdout: string): unknown {
  const lines = stdout.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? '';
    if (!line.startsWith('[')) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // tolerates: a banner line that starts with a bracket; the list is a later line or absent.
    }
  }
  throw new Error('pm2-jlist-unparseable: pm2 jlist printed no process list');
}
