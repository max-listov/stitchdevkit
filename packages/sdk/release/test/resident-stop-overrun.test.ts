import { expect, test } from 'bun:test';
import { createConnection } from 'node:net';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';

const tempRoot = temporaryRoots();

const fixture = path.resolve(import.meta.dir, 'fixtures/resident-overrun.ts');

async function stopWithHeldRead(
  mode: 'closing' | 'exiting' | 'blocked' | 'recovered',
  watchdogMs: number,
  blockMs = 0,
) {
  const root = await tempRoot('resident-overrun-');
  const child = spawnUnderTest(
    [process.execPath, fixture, root, mode, String(watchdogMs), String(blockMs)],
    { stdout: 'pipe', stderr: 'pipe', timeout: 12_000 },
  );
  let output = '';
  const stdout = (async () => {
    for await (const chunk of child.stdout) output += new TextDecoder().decode(chunk);
  })();
  try {
    await until(
      () => output.includes('"serving"'),
      5_000,
      'the resident reported serving',
    );
    const client = createConnection(path.join(root, 'resident.sock'));
    client.on('error', () => {});
    let answered = false;
    client.on('data', () => {
      answered = true;
    });
    client.write(
      `${JSON.stringify({
        schema: 'resident-node-read-request/v1',
        requestId: crypto.randomUUID(),
        operation: 'host-apps-snapshot',
      })}\n`,
    );
    // `exiting` answers at once; `closing` is held, so give it the same moment.
    // sleeps: a bounded wait that may end unanswered: a held request answers nothing, an exiting one answers at once.
    for (let attempt = 0; attempt < 50 && !answered; attempt += 1) await Bun.sleep(10);
    if (mode === 'recovered') {
      await until(
        () => output.includes('"loop-stalled"'),
        5_000,
        'the resident reported its stalled loop',
      );
      expect(output).toContain('"loop-stalled"');
    }
    const started = performance.now();
    child.kill('SIGTERM');
    const code = await child.exited;
    const elapsed = performance.now() - started;
    await stdout;
    client.destroy();
    const lines = output
      .trim()
      .split('\n')
      .map((line): Record<string, unknown> => JSON.parse(line));
    return { code, elapsed, lines, signal: child.signalCode };
  } finally {
    await stopProcessGroup(child);
  }
}

test('a read that ignores shutdown cannot hold the resident past its stop bound', async () => {
  const stop = await stopWithHeldRead('closing', 400);
  expect(stop.signal).toBeNull();
  expect(stop.code).toBe(1);
  expect(stop.elapsed).toBeLessThan(2_000);
  const overran = stop.lines.find((line) => line.event === 'stop-overran');
  expect(overran).toMatchObject({
    phase: 'closing',
    watchdogMs: 400,
    inFlight: { residentRead: 1, nodeObservation: 0, runtimeOwner: 0 },
  });
  expect(stop.lines.some((line) => line.event === 'stopped')).toBe(false);
}, 10_000);

test('a handle left behind after `stopped` is named and does not wait for SIGKILL', async () => {
  const stop = await stopWithHeldRead('exiting', 400);
  expect(stop.code).toBe(1);
  expect(stop.elapsed).toBeLessThan(2_000);
  expect(stop.lines.map((line) => line.event)).toEqual([
    'serving',
    'stopping',
    'stopped',
    'stop-overran',
  ]);
  expect(stop.lines.at(-1)).toMatchObject({
    phase: 'exiting',
    inFlight: { residentRead: 0, nodeObservation: 0, runtimeOwner: 0 },
  });
}, 10_000);

test('time a signal spent waiting for a blocked loop counts against the watchdog', async () => {
  // The loop is held for 4 s from the moment the read arrives; SIGTERM lands about
  // 0.5 s into that. Counting 5 s from `stopping` would exit near 8.5 s after the
  // signal; counting from the last tick before the stall exits near 4.5 s.
  const stop = await stopWithHeldRead('blocked', 5_000, 4_000);
  expect(stop.code).toBe(1);
  expect(stop.elapsed).toBeLessThan(6_000);
  const stopping = stop.lines.find((line) => line.event === 'stopping');
  expect(Number(stopping?.signalLagMs)).toBeGreaterThan(3_000);
  expect(stop.lines.find((line) => line.event === 'stop-overran')).toMatchObject({
    phase: 'closing',
    watchdogMs: 5_000,
  });
  expect(stop.lines.some((line) => line.event === 'loop-stalled')).toBe(true);
}, 15_000);

test('a new signal after a recovered stall still allows owned answers to drain', async () => {
  const stop = await stopWithHeldRead('recovered', 1_000, 1_500);
  expect(stop.signal).toBeNull();
  expect(stop.code).toBe(0);
  expect(stop.elapsed).toBeLessThan(1_000);
  expect(stop.lines.some((line) => line.event === 'stopped')).toBe(true);
  expect(stop.lines.some((line) => line.event === 'stop-overran')).toBe(false);
}, 10_000);
