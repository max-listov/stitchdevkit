import { expect, test } from 'bun:test';
import { NativeCommandError, runNativeCommand } from 'stitchkit/process';

test('installed native synchronous start settles exactly once before rejection and retains syscall cause', async () => {
  let calls = 0;
  let settled = false;
  const result = runNativeCommand({
    executable: process.execPath,
    args: process.platform === 'linux' ? ['-e', '', 'x'.repeat(200_000)] : ['\u0000'],
    timeoutMs: 1000,
    cleanupTimeoutMs: 500,
    onLeaderSettled: async (event) => {
      expect(event.kind).toBe('error');
      calls++;
      // sleeps: a leader-settled callback that takes time, so the command must wait for it.
      await Bun.sleep(10);
      settled = true;
    },
  });
  await expect(result).rejects.toMatchObject({
    code: 'COMMAND_UNAVAILABLE',
    ...(process.platform === 'linux' ? { cause: { code: 'E2BIG' } } : {}),
  });
  expect(calls).toBe(1);
  expect(settled).toBe(true);
  expect(
    (
      await runNativeCommand({
        executable: process.execPath,
        args: ['-e', ''],
        timeoutMs: 1000,
      })
    ).exitCode,
  ).toBe(0);
});

test('installed start cleanup failure preserves start cause and is bounded', async () => {
  const result = runNativeCommand({
    executable: process.execPath,
    args: process.platform === 'linux' ? ['-e', '', 'x'.repeat(200_000)] : ['\u0000'],
    timeoutMs: 1000,
    cleanupTimeoutMs: 25,
    onLeaderSettled: () => new Promise<void>(() => {}),
  });
  const started = performance.now();
  try {
    await result;
    throw new Error('failed start accepted');
  } catch (error) {
    expect(error).toBeInstanceOf(NativeCommandError);
    if (!(error instanceof NativeCommandError)) throw error;
    expect(error.code).toBe('COMMAND_CLEANUP');
    expect(error.cause).toBeInstanceOf(AggregateError);
    if (!(error.cause instanceof AggregateError)) throw error;
    expect(error.cause.errors).toContainEqual(
      expect.objectContaining({
        code: 'COMMAND_UNAVAILABLE',
        ...(process.platform === 'linux'
          ? { cause: expect.objectContaining({ code: 'E2BIG' }) }
          : {}),
      }),
    );
    expect(performance.now() - started).toBeLessThan(1000);
  }
});

test('installed throwing start hook retains exact cleanup error alongside syscall refusal', async () => {
  const cause = new Error('scope cleanup failed');
  let calls = 0;
  const failure = await runNativeCommand({
    executable: process.execPath,
    args: process.platform === 'linux' ? ['x'.repeat(200_000)] : ['\u0000'],
    timeoutMs: 1000,
    onLeaderSettled: () => {
      calls++;
      throw cause;
    },
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(NativeCommandError);
  if (
    !(failure instanceof NativeCommandError) ||
    !(failure.cause instanceof AggregateError)
  )
    throw failure;
  expect(failure.code).toBe('COMMAND_CLEANUP');
  const [initial, cleanup] = failure.cause.errors;
  expect(initial).toMatchObject({ code: 'COMMAND_UNAVAILABLE' });
  if (
    !(cleanup instanceof NativeCommandError) ||
    !(cleanup.cause instanceof AggregateError)
  )
    throw cleanup;
  expect(cleanup.cause.errors).toContain(cause);
  expect(calls).toBe(1);
});

test('installed native refusal uses structured deadline/output reasons and schema/preabort never settle a leader', async () => {
  for (const [args, options, reason] of [
    [['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 20 }, 'deadline'],
    [
      ['-e', "console.log('x'.repeat(10000))"],
      { timeoutMs: 1000, maxOutputBytes: 10 },
      'output-budget',
    ],
  ] satisfies [string[], { timeoutMs: number; maxOutputBytes?: number }, string][]) {
    await expect(
      runNativeCommand({ executable: process.execPath, args, ...options }),
    ).rejects.toMatchObject({ code: 'COMMAND_LIMIT', reason });
  }
  let calls = 0;
  const onLeaderSettled = () => {
    calls++;
  };
  expect(() =>
    runNativeCommand({ executable: '', timeoutMs: 1000, onLeaderSettled }),
  ).toThrow();
  expect(() =>
    runNativeCommand({
      executable: process.execPath,
      args: [],
      signal: AbortSignal.abort(),
      onLeaderSettled,
    }),
  ).toThrow();
  expect(calls).toBe(0);
});
