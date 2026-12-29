import { describe, expect, test } from 'bun:test';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';
import { takeNodeRunPlace } from '../src/node/run-place-acquire.ts';
import { enterNodeRunQueue } from '../src/node/run-policy.ts';
import { admitRun } from '../src/run/admission.ts';
import {
  enterRunQueue,
  readRunWaiters,
  runQueueFile,
} from '../src/run/admission-queue.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';
import { manualInterrupts } from './fixtures/run-interrupts.ts';

/*
 * The holders of the node's run place were written down and the runs waiting for it were not: a
 * reader that wanted the queue read command lines, which shows neither a gate waiting through its
 * environment nor a script waiting through the package, and dates a wait by its process. A run
 * that waits now writes itself where the holders are, and takes itself out however it ends.
 */

const tempRoot = temporaryRoots();

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

describe('the line for a run place', () => {
  test('a waiter is read with its label, the moment it began and its budget, and is gone once it leaves', async () => {
    const root = await tempRoot('devkit-run-queue-');
    const alive = new Set([5_001, 5_002]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };
    const first = await enterRunQueue({
      stateRoot: root,
      label: 'devkit-gates',
      waitSeconds: 600,
      pid: 5_001,
      now: () => new Date('2026-11-22T00:00:00Z'),
      budget: { memoryMb: 7_168, cpuPercent: 1_200, scratchMb: 3_072 },
      ...probe,
    });
    await enterRunQueue({
      stateRoot: root,
      label: 'stitchkit-verify',
      waitSeconds: 300,
      pid: 5_002,
      now: () => new Date('2026-11-22T00:00:05Z'),
      ...probe,
    });

    const line = await readRunWaiters(root, probe);
    expect(
      line.map((waiter) => [waiter.label, waiter.waitingSince, waiter.waitSeconds]),
    ).toEqual([
      ['devkit-gates', '2026-11-22T00:00:00.000Z', 600],
      ['stitchkit-verify', '2026-11-22T00:00:05.000Z', 300],
    ]);
    expect(line[0]?.budget?.memoryMb).toBe(7_168);
    expect(JSON.parse(await Bun.file(runQueueFile(root)).text()).schema).toBe(
      'run-queue/v1',
    );

    await first.leave();
    await first.leave();
    expect((await readRunWaiters(root, probe)).map((waiter) => waiter.label)).toEqual([
      'stitchkit-verify',
    ]);
  });

  test('a waiter whose process died is not in line, and the next to enter removes it', async () => {
    const root = await tempRoot('devkit-run-queue-');
    const alive = new Set([6_001, 6_002]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };
    await enterRunQueue({
      stateRoot: root,
      label: 'killed',
      waitSeconds: 60,
      pid: 6_001,
      ...probe,
    });
    alive.delete(6_001);
    expect(await readRunWaiters(root, probe)).toEqual([]);
    /* Reading changes nothing: the dead entry is still in the file until a writer removes it. */
    expect(JSON.parse(await Bun.file(runQueueFile(root)).text()).waiters).toHaveLength(1);

    await enterRunQueue({
      stateRoot: root,
      label: 'next',
      waitSeconds: 60,
      pid: 6_002,
      ...probe,
    });
    const written = JSON.parse(await Bun.file(runQueueFile(root)).text()).waiters;
    expect(written.map((waiter: { label: string }) => waiter.label)).toEqual(['next']);
  });
});

describe('a run that waits stands in line', () => {
  const FULL = 'run-admission-full: held by other-suite';

  function node(answers: readonly ('busy' | 'granted' | 'refused')[], wait?: number) {
    let clock = 0;
    let asked = 0;
    const events: string[] = [];
    const take = () =>
      takeNodeRunPlace({
        label: 'suite',
        ...(wait === undefined
          ? {}
          : {
              wait: {
                seconds: wait,
                now: () => clock,
                pause: async (ms) => {
                  clock += ms;
                },
              },
            }),
        report: () => {},
        queue: async ({ label, waitSeconds }) => {
          events.push(`enter ${label} ${waitSeconds}`);
          return {
            waitId: '00000000-0000-4000-8000-000000000001',
            leave: async () => {
              events.push('leave');
              return null;
            },
          };
        },
        ask: async () => {
          const answer = answers[Math.min(asked, answers.length - 1)];
          asked += 1;
          if (answer === 'granted')
            return {
              status: 'granted',
              held: {
                unit: 'devkit-run-0123456789ab.scope',
                manager: 'system',
                scratchBytes: 1_024,
                cpuPercent: 100,
              },
              wrapper: [],
              memoryMb: 512,
              release: async () => {},
            };
          if (answer === 'refused') return { status: 'refused', message: 'memory short' };
          events.push('busy');
          return { status: 'busy', message: FULL };
        },
      });
    return { take, events };
  }

  test('enters once at the first refusal it outlasts and leaves when it gets the place', async () => {
    const run = node(['busy', 'busy', 'busy', 'granted'], 600);
    expect((await run.take()).status).toBe('granted');
    expect(run.events).toEqual(['busy', 'enter suite 600', 'busy', 'busy', 'leave']);
  });

  test('leaves when the wait runs out, and when the node refuses for another reason', async () => {
    const timedOut = node(['busy'], 12);
    expect((await timedOut.take()).status).toBe('refused');
    expect(timedOut.events.at(-1)).toBe('leave');
    expect(timedOut.events.filter((event) => event.startsWith('enter'))).toHaveLength(1);

    const refused = node(['busy', 'refused'], 600);
    expect(await refused.take()).toEqual({ status: 'refused', message: 'memory short' });
    expect(refused.events).toEqual(['busy', 'enter suite 600', 'leave']);
  });

  test('a run that asks not to wait is refused without entering the line', async () => {
    const run = node(['busy'], 0);
    expect((await run.take()).status).toBe('refused');
    expect(run.events).toEqual(['busy']);
  });

  test('aborting signal during the wait sleep interrupts immediately and removes the waiter from run-waiters.json', async () => {
    const root = await tempRoot('devkit-run-queue-abort-');
    const probe = {
      probeOwner: probeWhere((pid) => pid === process.pid),
      readProcessIdentity: identity,
    };
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    let notifyWaiting: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      notifyWaiting = resolve;
    });

    const pending = takeNodeRunPlace({
      label: 'aborted-suite',
      wait: { seconds: 600 },
      signal: controller.signal,
      report: () => {
        notifyWaiting?.();
      },
      ask: async () => ({ status: 'busy', message: FULL }),
      queue: ({ label, waitSeconds, signal }) => {
        seenSignal = signal;
        return enterRunQueue({
          stateRoot: root,
          label,
          waitSeconds,
          ...(signal ? { signal } : {}),
          ...probe,
        });
      },
    });

    await waiting;
    expect(seenSignal).toBe(controller.signal);
    expect((await readRunWaiters(root, probe)).map((w) => w.label)).toEqual([
      'aborted-suite',
    ]);
    await new Promise<void>((resolve) => setImmediate(resolve));

    const abortAt = performance.now();
    controller.abort(new Error('wait-aborted'));
    await expect(pending).rejects.toThrow('wait-aborted');
    expect(performance.now() - abortAt).toBeLessThan(1_000);
    expect(await readRunWaiters(root, probe)).toEqual([]);
  });

  test('an interruption during the wait ends it at once, removes the waiter and stops listening', async () => {
    const root = await tempRoot('devkit-run-queue-sigint-');
    const probe = {
      probeOwner: probeWhere((pid) => pid === process.pid),
      readProcessIdentity: identity,
    };
    const interrupts = manualInterrupts();
    let notifyWaiting: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      notifyWaiting = resolve;
    });

    const pending = withNodeRunPlace({
      label: 'sigint-suite',
      wait: { seconds: 600 },
      report: () => {
        notifyWaiting?.();
      },
      inside: async () => 'inside',
      unmanaged: async () => 'unmanaged',
      granted: async () => 'granted',
      deps: {
        held: () => null,
        interrupts,
        take: (takeInput) =>
          takeNodeRunPlace({
            ...takeInput,
            ask: async () => ({ status: 'busy', message: FULL }),
            queue: ({ label, waitSeconds, signal }) =>
              enterRunQueue({
                stateRoot: root,
                label,
                waitSeconds,
                ...(signal ? { signal } : {}),
                ...probe,
              }),
          }),
      },
    });

    await waiting;
    expect(interrupts.listening()).toBe(1);
    expect((await readRunWaiters(root, probe)).map((w) => w.label)).toEqual([
      'sigint-suite',
    ]);
    await new Promise<void>((resolve) => setImmediate(resolve));

    const sigintAt = performance.now();
    interrupts.raise();
    await expect(pending).rejects.toThrow('node-run-interrupted');
    expect(performance.now() - sigintAt).toBeLessThan(1_000);
    expect(await readRunWaiters(root, probe)).toEqual([]);
    expect(interrupts.listening()).toBe(0);
  });

  test('enterNodeRunQueue rejects immediately when its signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('queue-aborted'));
    await expect(
      enterNodeRunQueue({
        label: 'suite',
        waitSeconds: 60,
        signal: controller.signal,
      }),
    ).rejects.toThrow('queue-aborted');
  });

  test('a leave failure after the place is granted releases the admitted slot in run-admissions.json', async () => {
    const root = await tempRoot('devkit-run-queue-slot-leak-');
    const probe = {
      probeOwner: probeWhere((pid) => pid === process.pid),
      readProcessIdentity: identity,
    };
    let clock = 0;
    let asked = 0;
    let released = 0;

    await expect(
      takeNodeRunPlace({
        label: 'suite',
        wait: {
          seconds: 600,
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
        },
        report: () => {},
        queue: async () => ({
          waitId: '00000000-0000-4000-8000-000000000002',
          leave: async () => {
            throw new Error('leave-queue-failed');
          },
        }),
        ask: async () => {
          asked += 1;
          if (asked === 1) return { status: 'busy', message: FULL };
          const admission = await admitRun({
            stateRoot: root,
            concurrentRuns: 1,
            label: 'suite',
            ...probe,
          });
          if (admission.status !== 'admitted')
            throw new Error(`unexpected-admission-${admission.status}`);
          expect((await readRunAdmissions(root)).admissions).toHaveLength(1);
          return {
            status: 'granted',
            held: {
              unit: 'devkit-run-0123456789ab.scope',
              manager: 'system',
              scratchBytes: 1_024,
              cpuPercent: 100,
            },
            wrapper: [],
            memoryMb: 512,
            release: async () => {
              released += 1;
              await admission.release();
            },
          };
        },
      }),
    ).rejects.toThrow('leave-queue-failed');

    expect(released).toBe(1);
    expect((await readRunAdmissions(root)).admissions).toEqual([]);
  });

  test('when both leave and release fail after granted, both errors travel in an AggregateError with cause', async () => {
    let clock = 0;
    let asked = 0;
    const leaveFailure = new Error('leave-failed');
    const releaseFailure = new Error('release-failed');

    const thrown = await takeNodeRunPlace({
      label: 'suite',
      wait: {
        seconds: 600,
        now: () => clock,
        pause: async (ms) => {
          clock += ms;
        },
      },
      report: () => {},
      queue: async () => ({
        waitId: '00000000-0000-4000-8000-000000000003',
        leave: async () => {
          throw leaveFailure;
        },
      }),
      ask: async () => {
        asked += 1;
        if (asked === 1) return { status: 'busy', message: FULL };
        return {
          status: 'granted',
          held: {
            unit: 'devkit-run-0123456789ab.scope',
            manager: 'system',
            scratchBytes: 1_024,
            cpuPercent: 100,
          },
          wrapper: [],
          memoryMb: 512,
          release: async () => {
            throw releaseFailure;
          },
        };
      },
    }).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(AggregateError);
    if (!(thrown instanceof AggregateError)) throw new Error('expected AggregateError');
    expect(thrown.errors).toEqual([leaveFailure, releaseFailure]);
    expect(thrown.cause).toBe(leaveFailure);
    expect(thrown.message).toContain('leave-failed');
    expect(thrown.message).toContain('release-failed');
  });
});
