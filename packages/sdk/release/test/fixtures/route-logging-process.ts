import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { until } from '../../../../../test/fixtures/until.ts';

export async function command(args: readonly [string, ...string[]], leaves?: string) {
  const { stdout, stderr, exitCode } = await runProcess(args, process.cwd(), {
    exact: true,
    timeoutMs: 10_000,
    ...(leaves === undefined ? {} : { leaves }),
  });
  return { stdout, stderr, exitCode };
}
/** Hold each reservation until all ports for the fixture have been selected. */
export async function selectLoopbackPorts<T>(
  select: (reserve: () => number) => T,
): Promise<T> {
  const listeners: Bun.Server<undefined>[] = [];
  const reserve = () => {
    const listener = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('reserved'),
    });
    listeners.push(listener);
    if (!listener.port) throw new Error('fixture ephemeral port missing');
    return listener.port;
  };
  try {
    return select(reserve);
  } finally {
    await Promise.all(listeners.map((listener) => listener.stop(true)));
  }
}
export async function reloadNginxFixture(
  pidFile: string,
  nginx: (args: string[]) => Promise<{ exitCode: number }>,
) {
  const master = (await readFile(pidFile, 'utf8')).trim();
  const previous = (await readFile(`/proc/${master}/task/${master}/children`, 'utf8'))
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  assert.equal((await nginx(['-s', 'reload'])).exitCode, 0);
  // Signal acknowledgement precedes worker replacement; prove the old generation retired.
  await until(async () =>
    (
      await Promise.all(
        previous.map((pid) =>
          readFile(`/proc/${pid}/stat`, 'utf8').then(
            () => false,
            (error: unknown) => {
              // A retired worker can disappear after /proc/stat opened but before read.
              if (
                error instanceof Error &&
                'code' in error &&
                (error.code === 'ENOENT' || error.code === 'ESRCH')
              )
                return true;
              throw error;
            },
          ),
        ),
      )
    ).every(Boolean),
  );
}

/** Inspect only the isolated manager and its current workers, never host nginx. */
export async function nginxFixtureWriterPids(pidFile: string): Promise<number[]> {
  const master = (await readFile(pidFile, 'utf8')).trim();
  assert.match(master, /^[1-9]\d*$/);
  const children = (await readFile(`/proc/${master}/task/${master}/children`, 'utf8'))
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const pids = [master, ...children].map(Number);
  assert.ok(pids.every((pid) => Number.isSafeInteger(pid) && pid > 0));
  return pids;
}
