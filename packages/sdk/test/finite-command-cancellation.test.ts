import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { type CommandSpec, runFiniteCommand } from '../src/command.ts';

const tempRoot = temporaryRoots();

const RUNTIME = process.execPath;

/** Stream every byte of both channels to `sink`; the command's own bound is the signal. */
function streaming(
  args: string[],
  sink: Extract<CommandSpec['output'], { stream: unknown }>['stream'],
  options: { maxBytes?: number; signal?: AbortSignal } = {},
) {
  return runFiniteCommand({
    argv: [RUNTIME, ...args],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: {
      stream: sink,
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    },
    signal: options.signal ?? new AbortController().signal,
  });
}

const settled = (action: Promise<unknown>) =>
  action.then(
    () => 'completed',
    (error: unknown) => error,
  );

test('a command whose signal is already aborted never spawns', async () => {
  const lifetime = new AbortController();
  lifetime.abort();
  await expect(
    runFiniteCommand({
      argv: ['/command-that-must-not-be-spawned'],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 } },
      signal: lifetime.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

test('captured output is the bytes the command wrote, not decoded text', async () => {
  const outcome = await runFiniteCommand({
    argv: [RUNTIME, '-e', 'process.stdout.write(new Uint8Array([0, 255, 254, 65, 0]))'],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 } },
    timeoutMs: 10_000,
  });
  expect([...outcome.stdout]).toEqual([0, 255, 254, 65, 0]);
});

test('a streamed budget overrun is a typed bound error and closes the sink lifetime', async () => {
  let sinkSignal: AbortSignal | undefined;
  await expect(
    streaming(
      [
        '-e',
        "console.log('ready');await Bun.sleep(30);await Bun.write(Bun.stderr,new Uint8Array(100));",
      ],
      async (_bytes, _channel, signal) => {
        sinkSignal = signal;
      },
      { maxBytes: 50 },
    ),
  ).rejects.toThrow('host-command-output-budget-exceeded');
  expect(sinkSignal?.aborted).toBe(true);
});

test('streaming forwards every byte with backpressure and settles before returning', async () => {
  let forwarded = 0;
  let calls = 0;
  const outcome = await streaming(
    [
      '-e',
      "await Bun.write(Bun.stdout, 'x'.repeat(2*1024*1024)); console.error('last');",
    ],
    async (bytes) => {
      // sleeps: a slow consumer of the forwarded output; the pause stands for back-pressure.
      await Bun.sleep(1);
      forwarded += bytes.byteLength;
      calls++;
    },
  );
  expect(outcome.exitCode).toBe(0);
  expect(outcome.stdout.byteLength).toBe(0);
  expect(forwarded).toBe(2 * 1024 * 1024 + 5);
  expect(calls).toBeGreaterThan(1);
});

test('a throwing sink rejects the command and cleans up its process', async () => {
  await expect(
    streaming(['-e', "console.log('ready');setInterval(()=>{},60000);"], () => {
      throw new Error('fixture-forwarding-failed');
    }),
  ).rejects.toThrow('fixture-forwarding-failed');
});

test('cancellation settles before a blocked sink is released and the process is gone', async () => {
  let ready: ((pid: number) => void) | undefined;
  let release: (() => void) | undefined;
  const started = new Promise<number>((resolve) => {
    ready = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lifetime = new AbortController();
  const reason = new Error('fixture-blocked-forward-cancel');
  const running = settled(
    streaming(
      ['-e', 'console.log(process.pid);setInterval(()=>{},60000);'],
      async (bytes) => {
        ready?.(Number(new TextDecoder().decode(bytes).trim()));
        await held;
      },
      { signal: lifetime.signal },
    ),
  );
  try {
    const pid = await started;
    lifetime.abort(reason);
    expect(
      // sleeps: the bound of a race that fails the test when the cancelled command never settles.
      await Promise.race([running, Bun.sleep(1500).then(() => 'cancel-did-not-settle')]),
    ).toBe(reason);
    expect(isProcessRunning(pid)).toBe(false);
  } finally {
    lifetime.abort(reason);
    release?.();
    await running;
  }
}, 3000);

test('cancelling kills a TERM-resistant descendant, not just the leader', async () => {
  const root = await tempRoot('finite-command-group-');
  const counter = path.join(root, 'writes');
  const lifetime = new AbortController();
  const writer = `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
let writes = 0;
setInterval(() => writeFileSync(${JSON.stringify(counter)}, String(++writes)), 10);`;
  const code = `Bun.spawn([process.execPath, '-e', ${JSON.stringify(writer)}], { stdout: 'inherit', stderr: 'inherit' });
setInterval(() => {}, 60_000);`;
  const outcome = settled(
    runFiniteCommand({
      argv: [RUNTIME, '-e', code],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4096 } },
      signal: lifetime.signal,
    }),
  );
  try {
    await until(() => Bun.file(counter).exists(), 2_000);
    const before = await readFile(counter, 'utf8');
    await until(
      async () => (await readFile(counter, 'utf8')) !== before,
      2_000,
      'the command kept counting while it ran',
    );
    const started = performance.now();
    lifetime.abort();
    expect(await outcome).toMatchObject({ name: 'AbortError' });
    expect(performance.now() - started).toBeLessThan(2_000);
    const after = await readFile(counter, 'utf8');
    // sleeps: a quiet window: after the abort the counter must not move again.
    await Bun.sleep(60);
    expect(await readFile(counter, 'utf8')).toBe(after);
  } finally {
    lifetime.abort();
    await outcome;
  }
}, 5_000);

test('cancelling a command that obeys SIGTERM does not wait out the kill grace', async () => {
  const lifetime = new AbortController();
  const outcome = settled(
    runFiniteCommand({
      argv: [RUNTIME, '-e', "console.log('ready'); setInterval(() => {}, 60_000)"],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4096 } },
      signal: lifetime.signal,
    }),
  );
  // sleeps: the command prints nothing observable before the abort; this lets it start.
  await Bun.sleep(150);
  const started = performance.now();
  lifetime.abort();
  expect(await outcome).toMatchObject({ name: 'AbortError' });
  expect(performance.now() - started).toBeLessThan(500);
}, 5_000);
