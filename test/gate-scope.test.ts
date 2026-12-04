import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { stopRunScopeAfter } from '../packages/sdk/release/src/node/run-place-scope.ts';
import {
  runEnvelopeCommand,
  runEnvelopeUnitName,
} from '../packages/sdk/release/src/run/envelope.ts';
import { stopRunEnvelopeScope } from '../packages/sdk/release/src/run/envelope-stop.ts';
import type { GateScope } from '../scripts/gate-scope.ts';
import {
  AVAILABLE_RUN_MANAGER,
  MISSING_RUN_MANAGER,
} from './fixtures/available-run-manager.ts';
import { testRequiring } from './fixtures/native-required.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { until } from './fixtures/until.ts';

const tempRoot = temporaryRoots();
const SCOPE: GateScope = { unit: 'devkit-run-0123456789ab.scope', manager: 'system' };

function recordingStop(answer: Awaited<ReturnType<typeof stopRunEnvelopeScope>>) {
  const stopped: GateScope[] = [];
  return {
    stopped,
    stop: async (scope: GateScope) => {
      stopped.push(scope);
      return answer;
    },
  };
}

describe('the scope a run opened is stopped on every outcome of the run', () => {
  test('a run that passed: the value comes back and the unit was stopped once, by name', async () => {
    const { stopped, stop } = recordingStop({ status: 'stopped', unit: SCOPE.unit });
    expect(await stopRunScopeAfter(SCOPE, async () => 7, stop)).toBe(7);
    expect(stopped).toEqual([SCOPE]);
  });

  test('a run that failed: the unit is still stopped and the run failure is the one that arrives', async () => {
    const failure = new Error('the suite failed');
    const { stopped, stop } = recordingStop({ status: 'stopped', unit: SCOPE.unit });
    const thrown = await stopRunScopeAfter(
      SCOPE,
      async () => {
        throw failure;
      },
      stop,
    ).catch((error: unknown) => error);
    expect(thrown).toBe(failure);
    expect(stopped).toEqual([SCOPE]);
  });

  test('a unit that already left is the ordinary answer of a run that ended by itself', async () => {
    const { stop } = recordingStop({ status: 'absent', unit: SCOPE.unit });
    expect(await stopRunScopeAfter(SCOPE, async () => 'ok', stop)).toBe('ok');
  });

  test('a unit that cannot be stopped fails a run that passed, because a green run must not keep a scope alive', async () => {
    const { stop } = recordingStop({
      status: 'unstoppable',
      unit: SCOPE.unit,
      detail: 'the manager refused',
    });
    const thrown = await stopRunScopeAfter(SCOPE, async () => 'ok', stop).catch(
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).toContain('run-scope-unstoppable');
  });

  test('a run that failed and a unit that cannot be stopped travel together', async () => {
    const failure = new Error('the suite failed');
    const { stop } = recordingStop({
      status: 'unstoppable',
      unit: SCOPE.unit,
      detail: 'the manager refused',
    });
    const thrown = await stopRunScopeAfter(
      SCOPE,
      async () => {
        throw failure;
      },
      stop,
    ).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(AggregateError);
    if (!(thrown instanceof AggregateError)) throw new Error('expected both failures');
    expect(thrown.errors[0]).toBe(failure);
    expect(String(thrown.errors[1])).toContain('run-scope-unstoppable');
    /* A refusal is read by its message: the run's failure leads it, the teardown follows. */
    expect(thrown.message).toBe(
      `the suite failed\nThe run failed and its scope could not be stopped: run-scope-unstoppable: the manager refused (${SCOPE.unit})`,
    );
  });

  test('a stop that itself throws is an unstoppable unit, not a lost failure', async () => {
    const thrown = await stopRunScopeAfter(
      SCOPE,
      async () => 'ok',
      async () => {
        throw new Error('systemctl is not installed');
      },
    ).catch((error: unknown) => error);
    expect(String(thrown)).toContain('systemctl is not installed');
  });

  test('a run that opened no scope stops nothing', async () => {
    const stopped: GateScope[] = [];
    const value = await stopRunScopeAfter(
      null,
      async () => 'held',
      async (scope) => {
        stopped.push(scope);
        return { status: 'stopped', unit: scope.unit };
      },
    );
    expect(value).toBe('held');
    expect(stopped).toEqual([]);
  });
});

/**
 * The same property against a real service manager: a payload that leaves a
 * process behind keeps its scope alive after the payload is done, which is the
 * state eight scopes were found in; stopping the unit by name ends all of it.
 */
describe('a scope kept alive by a leftover process is ended by the teardown', () => {
  const BUDGET = { memoryMb: 512, cpuPercent: 50, scratchMb: 64 };
  const managedTest = testRequiring(MISSING_RUN_MANAGER);

  async function unitState(unit: string): Promise<string> {
    const manager = AVAILABLE_RUN_MANAGER ?? 'user';
    const { stdout: text } = await runProcess(
      ['systemctl', `--${manager}`, 'show', unit, '--property=LoadState,ActiveState'],
      process.cwd(),
    );
    return text.split('\n').join(' ');
  }

  managedTest(
    'the leftover is alive after the payload, the unit is active, and neither survives the teardown',
    async () => {
      const manager = AVAILABLE_RUN_MANAGER ?? 'user';
      const root = await tempRoot('devkit-gate-scope-');
      const pidFile = path.join(root, 'leftover.pid');
      const unit = runEnvelopeUnitName('devkit-run-teardown-test');
      const scope: GateScope = { unit, manager };
      /* The payload ends at once; what it started in its own session stays, the way a supervisor does. */
      const payload = `setsid sleep 120 > /dev/null 2>&1 < /dev/null & echo $! > ${pidFile}`;
      const runPayload = async () => {
        const [launcher = 'systemd-run', ...launcherArguments] = runEnvelopeCommand(
          BUDGET,
          { unit, manager },
        );
        await runProcess(
          [launcher, ...launcherArguments, 'bash', '-c', payload],
          process.cwd(),
          {
            leaves:
              'the payload leaves a process in its scope on purpose; the teardown ends it',
          },
        );
        const leftover = Number((await readFile(pidFile, 'utf8')).trim());
        /* The control: without the teardown the unit is still held open by what the payload left. */
        expect(Number.isInteger(leftover)).toBe(true);
        expect(await unitState(unit)).toContain('ActiveState=active');
        return leftover;
      };
      try {
        const leftover = await stopRunScopeAfter(scope, runPayload);
        expect(await unitState(unit)).toContain('LoadState=not-found');
        await until(
          async () => !(await Bun.file(`/proc/${leftover}`).exists()),
          10_000,
          'the leftover process died with its scope',
        );
      } finally {
        await stopRunEnvelopeScope(scope).catch(() => undefined);
      }
    },
    60_000,
  );
});
