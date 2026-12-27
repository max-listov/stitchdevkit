import { describe, expect, test } from 'bun:test';
import type { RunWorkloadFailure } from '../src/run/workload/contract.ts';
import { executeLaunch, type LaunchDeps } from '../src/run/workload/launch-execute.ts';
import type {
  NodeRunWorkloadOptions,
  NodeRunWorkloadOutcome,
} from '../src/run/workload.ts';
import { launchRequest } from './fixtures/launch-request.ts';

const ADMISSION = 'c01bfe0f-47fc-49ed-93bc-b41e94ef534c';

const completed: NodeRunWorkloadOutcome = {
  status: 'completed',
  admissionId: ADMISSION,
  exitCode: 0,
  signal: null,
  reason: null,
  stdout: new Uint8Array(),
  stderr: new Uint8Array(),
};
const refused: NodeRunWorkloadOutcome = {
  status: 'refused',
  reason: 'run-workload-resident-unsupported',
  detail: 'not measured',
};

interface Machine {
  deps: LaunchDeps;
  calls: string[];
  runs: NodeRunWorkloadOptions[];
  lifetime: AbortController;
}

/** A launcher host that records what the launch asked of it, in order. */
function machine(
  changes: Partial<LaunchDeps> = {},
  outcome: NodeRunWorkloadOutcome = completed,
): Machine {
  const calls: string[] = [];
  const runs: NodeRunWorkloadOptions[] = [];
  const lifetime = new AbortController();
  return {
    calls,
    runs,
    lifetime,
    deps: {
      platform: 'linux',
      runWorkload: async (input) => {
        calls.push('run');
        runs.push(input);
        return outcome;
      },
      ownLifetime: async () => {
        calls.push('lifetime');
        return {
          signal: lifetime.signal,
          extend: () => {},
          close: async () => {
            calls.push('close');
          },
        };
      },
      readStdin: async () => {
        calls.push('stdin');
        return Buffer.from('input');
      },
      installedGuard: async () => {
        calls.push('guard');
        return undefined;
      },
      onOutput: async () => {},
      ...changes,
    },
  };
}

describe('a request that cannot run here is refused before anything is consumed', () => {
  for (const io of ['streaming', 'pty']) {
    test(`${io} refuses before stdin or lifetime is acquired`, async () => {
      const host = machine({}, { ...refused, reason: 'run-workload-io-unsupported' });
      const request = launchRequest({ io: io === 'pty' ? 'pty' : 'streaming' });
      expect(await executeLaunch(request, host.deps)).toMatchObject({
        status: 'refused',
        reason: 'run-workload-io-unsupported',
      });
      expect(host.calls).toEqual(['run']);
    });
  }
  test('a resident request goes to the runner for its refusal and touches no stdin, lifetime or guard', async () => {
    const host = machine({}, refused);
    const request = launchRequest({ mode: 'resident' });
    const result = await executeLaunch(request, host.deps);
    expect(result).toEqual({ schema: 'node-workload-result/v1', ...refused });
    expect(host.calls).toEqual(['run']);
    /* Asked only for its refusal, the runner is told not to stand in the node's line for it. */
    expect(host.runs).toEqual([{ ...request, wait: { seconds: 0 } }]);
  });

  test('a disposable request on another platform is refused the same way', async () => {
    const host = machine({ platform: 'darwin' }, refused);
    const result = await executeLaunch(launchRequest(), host.deps);
    expect(result.status).toBe('refused');
    expect(host.calls).toEqual(['run']);
  });

  test('a runner that does not refuse an unsupported request is a defect, not a result', async () => {
    const host = machine({}, completed);
    await expect(
      executeLaunch(launchRequest({ mode: 'resident' }), host.deps),
    ).rejects.toThrow('run-workload-refusal-unavailable');
  });
});

describe('a runnable request owns the supervisor lifetime for the span of the run', () => {
  test('a request that names a wait stands in the line for it, and its lifetime grows by the wait, not into the payload', async () => {
    const host = machine();
    const lifetimes: number[] = [];
    const extensions: number[] = [];
    const request = launchRequest({ waitSeconds: 600 });
    await executeLaunch(request, {
      ...host.deps,
      ownLifetime: async (ms) => {
        lifetimes.push(ms);
        return {
          signal: host.lifetime.signal,
          extend: (ms) => extensions.push(ms),
          close: async () => {},
        };
      },
    });
    expect(lifetimes).toEqual([request.timeoutMs + 600_000]);
    expect(host.runs[0]?.wait).toMatchObject({ seconds: 600 });
    /* A wait that grew behind raised runs grows the launch, so the payload keeps its time. */
    host.runs[0]?.wait?.extended?.(5_000);
    expect(extensions).toEqual([5_000]);

    const unnamed = machine();
    await executeLaunch(launchRequest({}), unnamed.deps);
    expect(unnamed.runs[0]?.wait).toMatchObject({ seconds: 0 });
  });

  test('lifetime, stdin and guard are resolved in that order, then the run, then the close', async () => {
    const host = machine();
    const request = launchRequest({ maxStdinBytes: 77 });
    let stdinBudget = 0;
    const result = await executeLaunch(request, {
      ...host.deps,
      readStdin: async (maxBytes, signal) => {
        stdinBudget = maxBytes;
        expect(signal).toBe(host.lifetime.signal);
        host.calls.push('stdin');
        return Buffer.from('input');
      },
    });
    expect(host.calls).toEqual(['lifetime', 'stdin', 'guard', 'run', 'close']);
    expect(stdinBudget).toBe(77);
    expect(result).toMatchObject({ status: 'completed', admissionId: ADMISSION });
    const [run] = host.runs;
    expect(run).toMatchObject({
      ...request,
      stdin: Buffer.from('input'),
      signal: host.lifetime.signal,
    });
    expect(run?.onOutput).toBe(host.deps.onOutput);
  });

  test('the guard command reaches the runner only when an installed guard was resolved', async () => {
    const without = machine();
    await executeLaunch(launchRequest(), without.deps);
    expect(without.runs[0] && 'guardCommand' in without.runs[0]).toBe(false);
    const withGuard = machine({
      installedGuard: async () => ['/opt/bin/node-workload-guard'],
    });
    await executeLaunch(launchRequest(), withGuard.deps);
    expect(withGuard.runs[0]?.guardCommand).toEqual(['/opt/bin/node-workload-guard']);
  });

  test('failures are in the result only when the run recorded some', async () => {
    const failures: RunWorkloadFailure[] = [
      { source: 'monitor', message: 'm', detail: 'd' },
    ];
    const quiet = await executeLaunch(launchRequest(), machine().deps);
    expect('failures' in quiet).toBe(false);
    const loud = await executeLaunch(
      launchRequest(),
      machine({}, { ...completed, reason: 'm', failures }).deps,
    );
    expect(loud).toMatchObject({ reason: 'm', failures });
  });

  test('a refusal of the runner on the runnable path passes through and still closes the lifetime', async () => {
    const host = machine({}, refused);
    const result = await executeLaunch(launchRequest(), host.deps);
    expect(result).toEqual({ schema: 'node-workload-result/v1', ...refused });
    expect(host.calls.at(-1)).toBe('close');
  });

  const failingSteps: [string, Partial<LaunchDeps>, string[]][] = [
    [
      'stdin',
      {
        readStdin: async () => {
          throw new Error('run-workload-stdin-budget-exceeded');
        },
      },
      ['lifetime', 'close'],
    ],
    [
      'the guard resolution',
      {
        installedGuard: async () => {
          throw new Error('run-workload-guard-identity-mismatch');
        },
      },
      ['lifetime', 'stdin', 'close'],
    ],
    [
      'the run',
      {
        runWorkload: async () => {
          throw new Error('run-workload-cancelled');
        },
      },
      ['lifetime', 'stdin', 'guard', 'close'],
    ],
  ];
  for (const [step, changes, expected] of failingSteps)
    test(`a failure of ${step} closes the lifetime and propagates`, async () => {
      const host = machine();
      const calls = host.calls;
      const failing = { ...host.deps, ...changes };
      await expect(executeLaunch(launchRequest(), failing)).rejects.toThrow(
        /^run-workload-/,
      );
      expect(calls).toEqual(expected);
    });

  test('a lifetime that cannot be owned propagates with nothing to close', async () => {
    const host = machine({
      ownLifetime: async () => {
        throw new Error('run-workload-supervisor-unavailable');
      },
    });
    await expect(executeLaunch(launchRequest(), host.deps)).rejects.toThrow(
      'run-workload-supervisor-unavailable',
    );
    expect(host.calls).toEqual([]);
  });
});
