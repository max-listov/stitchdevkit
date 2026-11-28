import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * Run the real service as its own process, because what is under test is what it
 * writes to stdout over a lifetime — and a lifetime ends with a signal, which a test
 * cannot send to itself. No build step: the entry imports the source directly.
 */
async function serve() {
  const root = await tempRoot('devkit-resident-lifecycle-');
  const entry = path.join(root, 'serve.ts');
  const source = path.join(
    import.meta.dir,
    '..',
    'src',
    'node/resident/node-read-run.ts',
  );
  /*
   * The service is given its own sockets and its own handlers, because the lines
   * under test belong to the process lifetime and not to the machine: reading the
   * installed node's root-owned profile made this test pass as root and fail as the
   * gate user, which is a test measuring whoever ran it. The handlers throw, since
   * nothing here asks a question — what is asked is whether the process says it is
   * serving.
   */
  const refuse =
    'async () => {\n    throw new Error("the lifecycle test asks no reads");\n  }';
  const handlerNames = [
    'snapshot',
    'failures',
    'targets',
    'observations',
    'plane',
    'ports',
    'routes',
    'databases',
    'publications',
    'receipt',
    'log',
  ];
  await writeFile(
    entry,
    [
      `import { runResidentNodeReadService } from ${JSON.stringify(source)};`,
      'process.exitCode = await runResidentNodeReadService({',
      `  socketPath: ${JSON.stringify(path.join(root, 'resident-read.sock'))},`,
      `  httpSocketPath: ${JSON.stringify(path.join(root, 'node-observation.sock'))},`,
      `  runtimeOwnerSocketPath: ${JSON.stringify(path.join(root, 'runtime-owner.sock'))},`,
      '  handlers: {',
      ...handlerNames.map((name) => `    ${name}: ${refuse},`),
      '  },',
      '});',
      '',
    ].join('\n'),
  );
  const child = spawnUnderTest([process.execPath, 'run', entry], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { child, root };
}

/** Read whole lines as they arrive, up to a count, without waiting for exit. */
async function lines(
  stream: ReadableStream<Uint8Array>,
  want: number,
  budgetMs = 20_000,
): Promise<Record<string, unknown>[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const found: Record<string, unknown>[] = [];
  let buffered = '';
  const deadline = Date.now() + budgetMs;
  try {
    while (found.length < want && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffered += decoder.decode(chunk.value, { stream: true });
      const parts = buffered.split('\n');
      buffered = parts.pop() ?? '';
      for (const part of parts) {
        if (part.trim().length === 0) continue;
        found.push(JSON.parse(part));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return found;
}

/*
 * This service wrote nothing for its whole life, and the cost of that was measured on
 * a macOS node: the two files the previous release gave its agent stayed at zero bytes
 * for three and a half hours, and the binary run by hand outside launchd wrote nothing
 * either. Two files that look like a service log and are always empty promise
 * observability that does not exist — a reader seeing zero concludes "quiet" when the
 * truth is "cannot speak".
 */
describe('a resident that says it is serving', () => {
  test('one line on serving, naming the sockets it owns, and one on the way out', async () => {
    const { child, root } = await serve();
    try {
      const serving = await lines(child.stdout, 1);
      /*
       * The child's own words when it said nothing: a test that reports only "zero
       * lines" sends the reader looking in the wrong place, which is what happened
       * the first time this failed under a different user.
       */
      if (serving.length === 0) {
        throw new Error(
          `the service wrote no lifecycle line; its stderr said: ${await streamText(child.stderr)}`,
        );
      }
      expect(serving).toHaveLength(1);
      expect(serving[0]).toMatchObject({
        schema: 'resident-node-read-lifecycle/v1',
        event: 'serving',
        pid: child.pid,
      });
      /* The sockets are the part no journal holds: which doors this process owns. */
      expect(serving[0]?.sockets).toEqual({
        residentRead: path.join(root, 'resident-read.sock'),
        nodeObservation: path.join(root, 'node-observation.sock'),
        runtimeOwner: null,
        consumerUpdateAuthority: null,
      });
      expect(String(serving[0]?.version)).toMatch(/^\d+\.\d+\.\d+$/);

      child.kill('SIGTERM');
      const closing = await lines(child.stdout, 2);
      /*
       * The same diagnostic the `serving` case already has, here too.
       *
       * It was missing exactly here, and the gate showed why that matters: this
       * assertion failed with `received value must be a non-null object`, which
       * says that a line is absent and nothing about why — so the first thing a
       * reader learns is that the test cannot tell them. How many lines arrived,
       * whether the child was still alive and what it said on stderr are all
       * knowable at this point, and reporting an absence without them is the
       * absence of an observation presented as one.
       */
      if (closing.length < 2) {
        const exited = await Promise.race([
          child.exited,
          // sleeps: the bound of a race that reports the child as still running when it never exits.
          new Promise((resolve) => setTimeout(() => resolve('still running'), 1_000)),
        ]);
        throw new Error(
          `after SIGTERM the service wrote ${closing.length} of 2 lifecycle lines ` +
            `(${JSON.stringify(closing)}); child exit: ${String(exited)}; ` +
            `its stderr said: ${await streamText(child.stderr)}`,
        );
      }
      /*
       * `stopping` is written BEFORE the close: a shutdown that hangs is exactly when
       * a reader needs the line, and a line written afterwards never arrives.
       */
      expect(closing[0]).toMatchObject({ event: 'stopping', signal: 'SIGTERM' });
      expect(closing[1]).toMatchObject({ event: 'stopped' });
      /*
       * The life's length on the line that knows it. The timestamps allow the
       * subtraction, but between lives the file is appended to and the two lines end
       * up screens apart — arithmetic across a scroll is arithmetic somebody gets
       * wrong. An unclean death writes no `stopped` at all, so a missing duration and
       * a missing line are the same signal.
       */
      const uptime = closing[1]?.uptimeMs;
      if (typeof uptime !== 'number') throw new Error('stopped carried no duration');
      expect(uptime).toBeGreaterThanOrEqual(0);
      expect(closing[0]).not.toHaveProperty('uptimeMs');
      /*
       * The field and the timestamps must be checkable against each other, because
       * the operator verifying it subtracts them: a duration measured from before
       * startup would exceed that difference by however long binding took, and read
       * as the field disagreeing with the clock. Generous bound — what is asserted is
       * that they describe the same interval, not how fast this machine is.
       */
      const servingAt = Date.parse(String(serving[0]?.at));
      const stoppedAt = Date.parse(String(closing[1]?.at));
      expect(Math.abs(stoppedAt - servingAt - uptime)).toBeLessThan(1_000);
      await child.exited;
    } finally {
      await stopProcessGroup(child);
    }
  }, 40_000);
});
