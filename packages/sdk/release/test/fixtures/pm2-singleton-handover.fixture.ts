import { beforeAll, expect, test } from 'bun:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Pm2StopFailure } from '../../src/adapters/index.ts';
import { readApps } from '../../src/adapters/pm2-inspection.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../../src/process/process-activation.ts';
import type { ProcessStopEvidence } from '../../src/process/process-activation-stop.ts';
import {
  createSingletonStand,
  POLICY,
  type SingletonEvent,
  STOP_TIMEOUT_MS,
} from './pm2-singleton-stand.ts';

/* A private daemon that is already up: its first start would print a banner into the first list. */
beforeAll(async () => {
  await runStageCommand({
    command: 'pm2',
    args: ['ping'],
    cwd: '/',
    descendants: 'terminate-after-leader',
    timeoutMs: 10_000,
    output: { capture: { maxBytes: 1_048_576 }, exit: 'require-zero' },
  });
});

function stopOf(result: ProcessActivationResult): ProcessStopEvidence | undefined {
  return result.operations?.find((operation) => operation.id === 'delete')?.stops?.[0];
}

/** What the journal says happened, in order, one word per event: `acquired:a`, `released:a`. */
function story(
  events: readonly SingletonEvent[],
  names: Record<string, string>,
): string[] {
  return events.map((event) => `${event.kind}:${names[event.sha] ?? '?'}`);
}

async function cleanup(cwd: string) {
  await runStageCommand({
    command: 'pm2',
    args: ['delete', 'all'],
    cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: 10_000,
    output: { capture: { maxBytes: 1_048_576 }, exit: 'judge' },
  });
}

test('a declared holder is drained, proven stopped and only then replaced: no overlap, and the stop is evidence', async () => {
  const s = await createSingletonStand(true);
  const names = { [s.sha.a]: 'a', [s.sha.b]: 'b' };
  await s.activate(s.sha.a, {});
  await s.ready(s.sha.a);
  const result = await s.activate(s.sha.b, await s.inspect(s.sha.a));
  await s.ready(s.sha.b);
  const events = await s.events();
  /* The whole story, in order: the old holder drained and let go before the new one took hold. */
  expect(story(events, names)).toEqual([
    'acquired:a',
    'draining:a',
    'released:a',
    'acquired:b',
  ]);
  const stop = stopOf(result);
  expect(stop).toMatchObject({
    name: 'bot',
    status: 'clean',
    observedStopped: true,
    policy: { source: 'generation', contract: POLICY },
  });
  expect([130, 143]).toContain(stop?.exitCode ?? -1);
  /* The stop finished before the successor held the resource, by the clock of both. */
  const acquiredB = events.find(
    (event) => event.kind === 'acquired' && event.sha === s.sha.b,
  );
  expect(Date.parse(stop?.completedAt ?? '')).toBeLessThanOrEqual(acquiredB?.at ?? 0);
  const released = events.find((event) => event.kind === 'released');
  expect(released?.at).toBeLessThan(acquiredB?.at ?? 0);
  await cleanup(s.contextOf(s.sha.b).releaseRoot);
}, 40_000);

test('a restart of the same release goes through the same barrier', async () => {
  const s = await createSingletonStand(true);
  const names = { [s.sha.a]: 'a' };
  await s.activate(s.sha.a, {});
  await s.ready(s.sha.a);
  const before = await s.inspect(s.sha.a);
  await rm(s.file(`ready-${s.sha.a}`));
  const result = await s.activate(s.sha.a, before, true);
  await s.ready(s.sha.a);
  const events = await s.events();
  expect(story(events, names)).toEqual([
    'acquired:a',
    'draining:a',
    'released:a',
    'acquired:a',
  ]);
  const pids = events
    .filter((event) => event.kind === 'acquired')
    .map((event) => event.pid);
  expect(new Set(pids).size).toBe(2);
  expect(stopOf(result)).toMatchObject({ status: 'clean', observedStopped: true });
  await cleanup(s.contextOf(s.sha.a).releaseRoot);
}, 40_000);

test('a holder that leaves by an exit its contract does not allow is a refused stop, and no successor starts', async () => {
  const s = await createSingletonStand(true);
  const names = { [s.sha.a]: 'a', [s.sha.b]: 'b' };
  await s.activate(s.sha.a, {});
  await s.ready(s.sha.a);
  const before = await s.inspect(s.sha.a);
  await writeFile(s.file('bad-exit'), '1');
  let failure: unknown;
  try {
    await s.activate(s.sha.b, before);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ProcessActivationFailure);
  if (!(failure instanceof ProcessActivationFailure)) throw failure;
  expect(failure.cause).toBeInstanceOf(Pm2StopFailure);
  if (!(failure.cause instanceof Pm2StopFailure)) throw failure.cause;
  expect(failure.cause.code).toBe('unclean-exit');
  expect(failure.cause.processName).toBe('bot');
  /* The boundary the engine's recovery reads: the stop was issued, the candidate never started. */
  expect(failure.result.progress).toMatchObject({
    predecessorStop: 'attempted',
    candidateStart: 'not-attempted',
  });
  /* The old holder drained and let go; the successor was never started. */
  expect(story(await s.events(), names)).toEqual([
    'acquired:a',
    'draining:a',
    'released:a',
  ]);
  expect(await readFile(s.file(`ready-${s.sha.b}`), 'utf8').catch(() => null)).toBeNull();
  await cleanup(s.contextOf(s.sha.a).releaseRoot);
}, 40_000);

test('a holder that never lets go is killed at the stop timeout, the stop is refused and no successor starts', async () => {
  const s = await createSingletonStand(true);
  const names = { [s.sha.a]: 'a', [s.sha.b]: 'b' };
  await s.activate(s.sha.a, {});
  await s.ready(s.sha.a);
  const before = await s.inspect(s.sha.a);
  await writeFile(s.file('stuck'), '1');
  let failure: unknown;
  try {
    await s.activate(s.sha.b, before);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ProcessActivationFailure);
  if (!(failure instanceof ProcessActivationFailure)) throw failure;
  expect(failure.cause).toBeInstanceOf(Pm2StopFailure);
  if (!(failure.cause instanceof Pm2StopFailure)) throw failure.cause;
  expect(failure.cause.code).toBe('unclean-exit');
  expect(failure.cause.evidence.signal).toBe('SIGKILL');
  expect(failure.result.progress).toMatchObject({
    predecessorStop: 'attempted',
    candidateStart: 'not-attempted',
  });
  /* It never drained or released, and the successor never took hold of the resource. */
  expect(story(await s.events(), names)).toEqual(['acquired:a']);
  expect(await readFile(s.file(`ready-${s.sha.b}`), 'utf8').catch(() => null)).toBeNull();
  await cleanup(s.contextOf(s.sha.a).releaseRoot);
}, 40_000);

/*
 * Without any stop contract, the fast path records an unverified retirement. A declared stop
 * window uses the verified barrier and its default clean exit code, even without a signal policy.
 */
test('without any stop contract replacement is unverified and the bad exit goes unnoticed', async () => {
  const s = await createSingletonStand(false);
  const names = { [s.sha.a]: 'a', [s.sha.b]: 'b' };
  await s.activate(s.sha.a, {});
  await s.ready(s.sha.a);
  const before = await s.inspect(s.sha.a);
  await writeFile(s.file('bad-exit'), '1');
  const result = await s.activate(s.sha.b, before);
  await s.ready(s.sha.b);
  expect(stopOf(result)).toMatchObject({ status: 'unverified', observedStopped: null });
  expect(story(await s.events(), names)).toContain('acquired:b');
  await cleanup(s.contextOf(s.sha.b).releaseRoot);
}, 40_000);

test('an unselected timeout declaration does not impose a stop barrier on a legacy holder', async () => {
  const s = await createSingletonStand(false, false, { unselectedTimeout: true });
  const names = { [s.sha.a]: 'a', [s.sha.b]: 'b' };
  await s.activate(s.sha.a, {});
  await s.ready(s.sha.a);
  const before = await s.inspect(s.sha.a);
  const rowsBefore = await readApps(s.contextOf(s.sha.a).project);
  const oldBot = rowsBefore.find((row) => row.name === 'bot');
  if (!oldBot || oldBot.pid <= 0) throw new Error('The legacy holder is not running');
  expect(oldBot.pm2_env.kill_timeout).toBeUndefined();
  expect(oldBot.pm2_env.status).toBe('online');
  expect(rowsBefore.some((row) => row.name === 'unselected')).toBeFalse();
  await writeFile(s.file('bad-exit'), '1');
  const result = await s.activate(s.sha.b, before);
  await s.ready(s.sha.b);
  expect(stopOf(result)).toMatchObject({
    name: 'bot',
    status: 'unverified',
    observedStopped: null,
  });
  expect(stopOf(result)?.policy).toBeUndefined();
  expect(
    result.operations?.flatMap((operation) => operation.predecessorStopTimeouts ?? []),
  ).toEqual([]);
  expect(story(await s.events(), names)).toEqual([
    'acquired:a',
    'draining:a',
    'released:a',
    'acquired:b',
  ]);
  const rowsAfter = await readApps(s.contextOf(s.sha.b).project);
  const newBot = rowsAfter.find((row) => row.name === 'bot');
  if (!newBot || newBot.pid <= 0) throw new Error('The successor holder is not running');
  expect(newBot.pid).not.toBe(oldBot.pid);
  expect(newBot.pm2_env.kill_timeout).toBeUndefined();
  expect(newBot.pm2_env.status).toBe('online');
  expect(rowsAfter.some((row) => row.name === 'unselected')).toBeFalse();
  await cleanup(s.contextOf(s.sha.b).releaseRoot);
}, 40_000);

test('a stop window alone verifies the default clean exit and refuses exit 1 before a successor starts', async () => {
  const s = await createSingletonStand(false, true);
  const names = { [s.sha.a]: 'a', [s.sha.b]: 'b' };
  await s.activate(s.sha.a, {});
  await s.ready(s.sha.a);
  const before = await s.inspect(s.sha.a);
  await writeFile(s.file('bad-exit'), '1');
  let failure: unknown;
  try {
    await s.activate(s.sha.b, before);
  } catch (error) {
    failure = error;
  }
  if (!(failure instanceof ProcessActivationFailure))
    throw new Error('An undeclared bad exit passed the verified stop window', {
      cause: failure,
    });
  expect(failure.cause).toBeInstanceOf(Pm2StopFailure);
  if (!(failure.cause instanceof Pm2StopFailure)) throw failure.cause;
  expect(failure.cause.code).toBe('unclean-exit');
  expect(failure.cause.evidence).toMatchObject({
    policy: null,
    status: 'failed',
    commandIssued: true,
    observedStopped: true,
    exitCode: 1,
    journalExitCode: 1,
  });
  expect(failure.result.progress).toMatchObject({
    predecessorStop: 'attempted',
    candidateStart: 'not-attempted',
    currentSwitch: 'not-attempted',
  });
  expect(
    failure.result.operations?.flatMap(
      (operation) => operation.predecessorStopTimeouts ?? [],
    ),
  ).toContainEqual(
    expect.objectContaining({
      name: 'bot',
      verdict: 'accepted',
      effectiveTimeoutMs: STOP_TIMEOUT_MS,
      requiredTimeoutMs: STOP_TIMEOUT_MS,
      commandIssued: false,
    }),
  );
  expect(story(await s.events(), names)).toEqual([
    'acquired:a',
    'draining:a',
    'released:a',
  ]);
  expect(await readFile(s.file(`ready-${s.sha.b}`), 'utf8').catch(() => null)).toBeNull();
  await cleanup(s.contextOf(s.sha.a).releaseRoot);
}, 40_000);

/*
 * The first adoption: a holder the engine never started, so there is no record of how it stops. The
 * declaration cannot be proven against it, so nothing is touched: the old holder keeps the resource and
 * no successor starts, until the adoption is made explicit.
 */
test('a holder the engine never bound is refused before anything is stopped, and it keeps the resource', async () => {
  const s = await createSingletonStand(true);
  const names = { [s.sha.a]: 'a', [s.sha.b]: 'b', legacy: 'legacy' };
  const { releaseRoot } = s.contextOf(s.sha.a);
  await runStageCommand({
    command: 'pm2',
    args: [
      'start',
      path.join(releaseRoot, 'bot.js'),
      '--name',
      'bot',
      '--interpreter',
      process.execPath,
    ],
    cwd: releaseRoot,
    env: { LEGACY_NAME: 'legacy', PATH: Bun.env.PATH ?? '' },
    descendants: 'terminate-after-leader',
    timeoutMs: 20_000,
    output: { capture: { maxBytes: 1_048_576 }, exit: 'require-zero' },
  });
  await s.ready('legacy');
  const legacy = (await readApps(s.contextOf(s.sha.b).project)).find(
    (row) => row.name === 'bot',
  );
  if (!legacy || legacy.pid <= 0) throw new Error('The legacy holder is not running');
  const before = await s.inspect(s.sha.b);
  let failure: unknown;
  try {
    await s.activate(s.sha.b, before);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ProcessActivationFailure);
  if (!(failure instanceof ProcessActivationFailure)) throw failure;
  expect(failure.cause).toBeInstanceOf(Error);
  if (!(failure.cause instanceof Error)) throw failure.cause;
  expect(failure.cause.message).toContain(
    'pm2-predecessor-stop-timeout-instance-unproven',
  );
  expect(failure.result.progress).toMatchObject({
    predecessorStop: 'not-attempted',
    candidateStart: 'not-attempted',
    currentSwitch: 'not-attempted',
  });
  expect(
    failure.result.operations?.flatMap(
      (operation) => operation.predecessorStopTimeouts ?? [],
    ),
  ).toContainEqual(
    expect.objectContaining({
      name: 'bot',
      verdict: 'refused',
      commandIssued: false,
      refusal: 'pm2-predecessor-stop-timeout-instance-unproven',
    }),
  );
  expect(story(await s.events(), names)).toEqual(['acquired:legacy']);
  const preserved = (await readApps(s.contextOf(s.sha.b).project)).find(
    (row) => row.name === 'bot',
  );
  expect(preserved?.pid).toBe(legacy.pid);
  expect(preserved?.pm2_env.restart_time).toBe(legacy.pm2_env.restart_time);
  expect(preserved?.pm2_env.kill_timeout).toBe(legacy.pm2_env.kill_timeout);
  expect(preserved?.pm2_env.status).toBe('online');
  expect(await readFile(s.file(`ready-${s.sha.b}`), 'utf8').catch(() => null)).toBeNull();
  await cleanup(releaseRoot);
}, 40_000);
