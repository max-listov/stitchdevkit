import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:net';
import path from 'node:path';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  RESIDENT_READER_WINDOW_MS,
  waitForResidentReader,
} from '../src/host-apps/install/resident-reader.ts';
import { ResidentNodeReadRequestSchema } from '../src/node/resident/node-read-request.ts';
import { installFailureCodeOf } from '../src/node/update/install-terminal.ts';
import type { NodeLoadSnapshot } from '../src/node/update/load-budget.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';

const tempRoot = temporaryRoots();

const IDLE_HOST_LOAD: NodeLoadSnapshot = {
  load1: 0.25,
  load5: 0.25,
  load15: 0.25,
  cpus: 8,
  loadPerCpu: 0.03125,
};

const SATURATED_HOST_LOAD: NodeLoadSnapshot = {
  load1: 32,
  load5: 28,
  load15: 20,
  cpus: 8,
  loadPerCpu: 4,
};

/** A reader whose process lives and which answers its proof only from `answersAtMs` on. */
function startingReader(answersAtMs: number) {
  const clock = { ms: 0, proofs: 0 };
  return {
    clock,
    wait: (
      options: {
        alive?: (pid: number) => boolean;
        sampleLoad?: () => NodeLoadSnapshot;
      } = {},
    ) =>
      waitForResidentReader({
        socketPath: '/nowhere/reader.sock',
        pid: 4_242,
        prove: async () => {
          clock.proofs += 1;
          if (clock.ms < answersAtMs)
            throw new Error('catalog-reader-unavailable: not answering yet');
        },
        alive: options.alive ?? (() => true),
        now: () => clock.ms,
        sleep: async (ms) => {
          clock.ms += ms;
        },
        sampleLoad: options.sampleLoad ?? (() => IDLE_HOST_LOAD),
      }),
  };
}

async function refusalOf(wait: Promise<void>): Promise<NodeUpdateRefusal> {
  const outcome = await wait.then(
    () => 'answered',
    (error: unknown) => error,
  );
  if (!(outcome instanceof NodeUpdateRefusal))
    throw new Error(`expected a refusal, got ${String(outcome)}`);
  return outcome;
}

describe('the reader an install started', () => {
  test('is waited for past five seconds while its process lives', async () => {
    /* The start that was rolled back: 6.3 s from the stop of the previous reader. */
    const reader = startingReader(6_300);

    await reader.wait();

    expect(reader.clock.ms).toBe(6_300);
  });

  test('refuses the install at once when its process is gone', async () => {
    const reader = startingReader(Number.POSITIVE_INFINITY);

    const refusal = await refusalOf(reader.wait({ alive: () => false }));

    expect(refusal.externalDetail()).toBe('node-update-resident-reader-exited');
    expect(reader.clock).toEqual({ ms: 0, proofs: 1 });
  });

  test('refuses the install when its process lives and the window closes unanswered', async () => {
    const reader = startingReader(Number.POSITIVE_INFINITY);

    const refusal = await refusalOf(reader.wait());

    expect(refusal.externalDetail()).toBe('node-update-resident-reader-not-ready');
    expect(reader.clock.ms).toBe(RESIDENT_READER_WINDOW_MS);
    /* What the last proof said stays with the refusal, for the node's own record. */
    expect(refusal.cause).toEqual(
      new Error('catalog-reader-unavailable: not answering yet'),
    );
  });

  test('extends the waiting window under host load and still caps unanswered starts', async () => {
    const slowUnderLoad = startingReader(60_000);
    await slowUnderLoad.wait({ sampleLoad: () => SATURATED_HOST_LOAD });
    expect(slowUnderLoad.clock.ms).toBe(60_000);

    const hungUnderLoad = startingReader(Number.POSITIVE_INFINITY);
    const refusal = await refusalOf(
      hungUnderLoad.wait({ sampleLoad: () => SATURATED_HOST_LOAD }),
    );
    expect(refusal.externalDetail()).toBe('node-update-resident-reader-not-ready');
    expect(hungUnderLoad.clock.ms).toBe(RESIDENT_READER_WINDOW_MS * 4);
  });

  test('names each refusal to the machine that asked for the update', () => {
    const said = new Error('catalog-reader-unavailable: the socket is not there');
    expect(
      installFailureCodeOf(
        new NodeUpdateRefusal('resident-reader-exited', { cause: said }),
      ),
    ).toBe('resident-reader-exited');
    expect(
      installFailureCodeOf(
        new NodeUpdateRefusal('resident-reader-not-ready', { cause: said }),
      ),
    ).toBe('resident-reader-not-ready');
  });

  test('is proved by its own answer on the socket, as the process the manager named', async () => {
    const socketPath = path.join(await tempRoot('reader-wait-'), 'reader.sock');
    const server = createServer((socket) =>
      socket.once('data', (chunk) => {
        const request = ResidentNodeReadRequestSchema.parse(JSON.parse(chunk.toString()));
        socket.end(
          `${JSON.stringify({
            schema: 'resident-node-read-response/v1',
            requestId: request.requestId,
            status: 'ok',
            operation: 'catalog-reader-capability',
            result: { candidateSha256: null, pid: process.pid },
          })}\n`,
        );
      }),
    );
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      await waitForResidentReader({ socketPath, pid: process.pid });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('is refused as exited when the process that was started has really ended', async () => {
    const socketPath = path.join(await tempRoot('reader-wait-'), 'reader.sock');
    const ended = spawnUnderTest([process.execPath, '-e', ''], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    await ended.exited;
    const started = performance.now();

    const refusal = await refusalOf(
      waitForResidentReader({ socketPath, pid: ended.pid }),
    );

    expect(refusal.code).toBe('resident-reader-exited');
    expect(String(refusal.cause)).toContain('catalog-reader-unavailable');
    /* Not the window: the process is gone, and the refusal does not wait to learn it. */
    expect(performance.now() - started).toBeLessThan(RESIDENT_READER_WINDOW_MS / 2);
  });
});
