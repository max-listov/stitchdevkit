import { expect, test } from 'bun:test';
import { createHostAppsControlInvocation } from '../src/host-apps/control-options.ts';
import { restartObservedPm2Process } from '../src/host-apps/pm2/restart.ts';
import { bindPm2ProcessScope } from '../src/host-apps/pm2/scope.ts';
import { fixturePm2Scope } from './fixtures/pm2-scoped-capture.ts';

const selected = bindPm2ProcessScope(
  {
    name: 'example',
    pm_id: 3,
    pid: 4242,
    monit: {},
    pm2_env: { status: 'online', restart_time: 0, pm_uptime: 1 },
  },
  fixturePm2Scope(),
);
const succeeded = async () => ({ exitCode: 0, stdout: '', stderr: '' });

test('every pause of a restart wait goes through the one injected sleep, with the invocation signal', async () => {
  const control = createHostAppsControlInvocation();
  const pauses: Array<{ milliseconds: number; signal: AbortSignal | undefined }> = [];
  try {
    const outcome = await restartObservedPm2Process({
      command: 'pm2',
      capture: succeeded,
      selected,
      control,
      readCandidate: async () => null,
      sleep: async (milliseconds, signal) => {
        pauses.push({ milliseconds, signal });
      },
    });
    expect(outcome).toEqual({ status: 'not-ready', reason: 'readiness-timeout' });
    expect(pauses).toHaveLength(60);
    expect(pauses.every((pause) => pause.milliseconds === 250)).toBe(true);
    expect(pauses.every((pause) => pause.signal === control.signal)).toBe(true);
  } finally {
    control.close();
  }
});

test('without an injected sleep the same wait ends the moment the invocation is cancelled', async () => {
  const caller = new AbortController();
  const control = createHostAppsControlInvocation({ signal: caller.signal });
  try {
    const waiting = restartObservedPm2Process({
      command: 'pm2',
      capture: succeeded,
      selected,
      control,
      readCandidate: async () => null,
    });
    const reason = new Error('operator cancelled');
    // sleeps: the caller cancels while the injected sleep is waiting; the delay is the interval under test.
    setTimeout(() => caller.abort(reason), 20);
    const started = performance.now();
    await expect(waiting).rejects.toBe(reason);
    expect(performance.now() - started).toBeLessThan(200);
  } finally {
    control.close();
  }
});
