import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import {
  collectProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilModulePath } from '../../../../test/fixtures/until.ts';
import { NODE_RUN_ENVIRONMENT } from '../../src/node-run-environment.ts';
import type { HeldNodeRun } from '../src/node/held-run.ts';
import { DEFAULT_NODE_RUN_WAIT_SECONDS } from '../src/node/run-line.ts';
import {
  NodeRunInterruptedError,
  runPlaceEnvironment,
  withNodeRunPlace,
} from '../src/node/run-place.ts';
import { type NodeRunPlace, takeNodeRunPlace } from '../src/node/run-place-acquire.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { runNodePlaceCli } from '../src/node/run-place-cli.ts';
import { runInNodePlace } from '../src/node/run-place-command.ts';
import { runStepPlanInNodePlace } from '../src/node/run-step-plan.ts';
import { manualInterrupts } from './fixtures/run-interrupts.ts';

const HELD: HeldNodeRun = {
  unit: 'devkit-run-0123456789ab.scope',
  manager: 'system',
  scratchBytes: 1_024,
  cpuPercent: 400,
};
const FULL =
  'run-admission-full: this node admits 1 concurrent run(s) and is holding that many; held by other-suite (pid 4242)';
const tempRoot = temporaryRoots();

function granted(released: string[]): Extract<NodeRunPlace, { status: 'granted' }> {
  return {
    status: 'granted',
    held: HELD,
    wrapper: ['systemd-run', '--scope', `--unit=${HELD.unit}`],
    memoryMb: 512,
    release: async () => {
      released.push('released');
    },
  };
}

/** A node that answers what the test scripts, and a clock that moves only when the run pauses. */
/** `askMs`: what one ask of the node costs on the clock; a real ask is not instant. */
function scriptedNode(
  answers: readonly ('busy' | 'other-busy' | 'granted')[],
  askMs = 0,
) {
  let clock = 0;
  let asked = 0;
  const lines: string[] = [];
  const released: string[] = [];
  return {
    lines,
    released,
    asked: () => asked,
    take: (waitSeconds: number | 'default') =>
      takeNodeRunPlace({
        label: 'suite',
        wait: {
          ...(waitSeconds === 'default' ? {} : { seconds: waitSeconds }),
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
        },
        report: (line) => lines.push(line),
        /* The line is the node's; `a-run-waiting-for-the-place-is-in-line` proves it. */
        queue: async () => null,
        ask: async () => {
          const answer = answers[Math.min(asked, answers.length - 1)];
          asked += 1;
          clock += askMs;
          if (answer === 'granted') return granted(released);
          return {
            status: 'busy',
            message:
              answer === 'busy' ? FULL : FULL.replace('other-suite', 'third-suite'),
          };
        },
      }),
  };
}

describe('a run that finds the place taken', () => {
  test('is refused at once with the holder named when it asks not to wait', async () => {
    const node = scriptedNode(['busy']);
    expect(await node.take(0)).toEqual({ status: 'refused', message: FULL });
    expect(node.asked()).toBe(1);
    expect(node.lines).toEqual([]);
  });

  test('stands in line for the default two hours when it names no wait', async () => {
    const node = scriptedNode(['busy', 'granted']);
    expect((await node.take('default')).status).toBe('granted');
    expect(node.lines).toEqual([
      `→ waiting for a run place, 0 s of ${DEFAULT_NODE_RUN_WAIT_SECONDS} s: ${FULL}`,
    ]);
  });

  test('stands in line when it asked to, says whom it waits for once, and takes the place when it frees', async () => {
    const node = scriptedNode(['busy', 'busy', 'busy', 'granted']);
    expect((await node.take(600)).status).toBe('granted');
    expect(node.asked()).toBe(4);
    expect(node.lines).toEqual([`→ waiting for a run place, 0 s of 600 s: ${FULL}`]);
  });

  test('repeats the line each minute and when the holder changes', async () => {
    const waiting: ('busy' | 'other-busy' | 'granted')[] = new Array(13).fill('busy');
    const node = scriptedNode([...waiting, 'other-busy', 'granted']);
    expect((await node.take(600)).status).toBe('granted');
    expect(node.lines).toEqual([
      `→ waiting for a run place, 0 s of 600 s: ${FULL}`,
      `→ waiting for a run place, 60 s of 600 s: ${FULL}`,
      `→ waiting for a run place, 65 s of 600 s: ${FULL.replace('other-suite', 'third-suite')}`,
    ]);
  });

  /* Waiting for memory once printed a line every five seconds, because the figure moved on each ask. */
  test('waiting for memory is said when the shortage begins and each minute, not on every new figure', async () => {
    let clock = 0;
    let asked = 0;
    const lines: string[] = [];
    const place = await takeNodeRunPlace({
      label: 'suite',
      wait: {
        seconds: 600,
        now: () => clock,
        pause: async (ms) => {
          clock += ms;
        },
      },
      report: (line) => lines.push(line),
      queue: async () => null,
      ask: async () => {
        asked += 1;
        if (asked > 14) return granted([]);
        return {
          status: 'busy',
          message: `run-headroom-insufficient: memory: ${asked}.00 GiB available, 7.00 GiB required.`,
          waitsFor: 'run-headroom-insufficient',
        };
      },
    });
    expect(place.status).toBe('granted');
    expect(lines).toEqual([
      '→ waiting for a run place, 0 s of 600 s: run-headroom-insufficient: memory: 1.00 GiB available, 7.00 GiB required.',
      '→ waiting for a run place, 60 s of 600 s: run-headroom-insufficient: memory: 13.00 GiB available, 7.00 GiB required.',
    ]);
  });

  test('is refused with the holder and the time it waited when the wait runs out', async () => {
    const node = scriptedNode(['busy']);
    expect(await node.take(12)).toEqual({
      status: 'refused',
      message: `${FULL} Waited 12 s of 12 s for the place.`,
    });
    /* Asked at 0, 5, 10 and 12 s: the last part of the wait is waited too. */
    expect(node.asked()).toBe(4);
  });

  test('a wait shorter than one poll is waited to its end, and a wait of 0 refuses at once', async () => {
    /* An ask takes 100 ms, as on a node: the first refusal comes after the clock has moved. */
    const short = scriptedNode(['busy'], 100);
    expect(await short.take(5)).toEqual({
      status: 'refused',
      message: `${FULL} Waited 5 s of 5 s for the place.`,
    });
    expect(short.asked()).toBe(2);
    const none = scriptedNode(['busy']);
    expect(await none.take(0)).toEqual({ status: 'refused', message: FULL });
    expect(none.asked()).toBe(1);
  });
});

describe('one command as one admitted run', () => {
  function recorded(place: NodeRunPlace, held: HeldNodeRun | null = null) {
    const executed: { argv: readonly string[]; run: string | undefined }[] = [];
    const stopped: string[] = [];
    const lines: string[] = [];
    let taken = 0;
    const run = async (exitCode = 0) =>
      runInNodePlace({
        label: 'suite',
        argv: ['bun', 'test'],
        report: (line) => lines.push(line),
        deps: {
          ...(place.status === 'unmanaged'
            ? { namedRunDirectory: path.join(await tempRoot('test-run-place-'), 'named') }
            : {}),
          /* The environment the run inherits, stated: under `devkit run` or the gate the test's own
           * one already names compiler places, and a run handed them keeps them and says nothing. */
          ambientEnvironment: {
            PATH: Bun.env.PATH,
            HOME: await tempRoot('test-run-place-home-'),
          },
          held: () => held,
          take: async () => {
            taken += 1;
            return place;
          },
          stop: async (scope) => {
            stopped.push(scope.unit);
            return { status: 'stopped', unit: scope.unit };
          },
          execute: async (argv, environment) => {
            executed.push({
              argv,
              run:
                environment !== 'ambient' && 'declared' in environment
                  ? environment.declared[NODE_RUN_ENVIRONMENT]
                  : undefined,
            });
            return exitCode;
          },
        },
      });
    return { run, executed, stopped, lines, taken: () => taken };
  }

  test("a granted run starts behind the scope with the run named, answers the command's code, and gives everything back", async () => {
    const released: string[] = [];
    const node = recorded(granted(released));
    expect(await node.run(3)).toEqual({ status: 'ran', exitCode: 3 });
    expect(node.executed).toEqual([
      {
        argv: ['systemd-run', '--scope', `--unit=${HELD.unit}`, 'bun', 'test'],
        run: JSON.stringify(HELD),
      },
    ]);
    expect(node.stopped).toEqual([HELD.unit]);
    expect(released).toEqual(['released']);
  });

  test('a cgroup-scoped run strips session D-Bus variables on granted and nested inside paths, while queue-only runs preserve them', async () => {
    const ambient = {
      PATH: '/usr/bin',
      KEEP_ME: '1',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus',
      DBUS_SESSION_BUS_PID: '1234',
      DBUS_SESSION_BUS_WINDOWID: '5678',
      DBUS_STARTER_ADDRESS: 'unix:path=/run/user/0/bus',
      DBUS_STARTER_BUS_TYPE: 'session',
    };
    const seen: Record<string, string>[] = [];
    const captureExecute = async (
      _argv: readonly [string, ...string[]],
      environment: 'ambient' | { declared: Record<string, string> },
    ) => {
      if (environment === 'ambient') throw new Error('expected declared environment');
      seen.push(environment.declared);
      return 0;
    };

    const grantedOutcome = await runInNodePlace({
      label: 'suite',
      argv: ['bun', 'test'],
      report: () => {},
      deps: {
        held: () => null,
        ambientEnvironment: ambient,
        take: async () => granted([]),
        stop: async (scope) => ({ status: 'stopped', unit: scope.unit }),
        execute: captureExecute,
      },
    });
    expect(grantedOutcome).toEqual({ status: 'ran', exitCode: 0 });

    const insideOutcome = await runInNodePlace({
      label: 'suite',
      argv: ['bun', 'test'],
      report: () => {},
      deps: {
        held: () => HELD,
        ambientEnvironment: ambient,
        execute: captureExecute,
      },
    });
    expect(insideOutcome).toEqual({ status: 'ran', exitCode: 0 });

    const queueOnlyOutcome = await runInNodePlace({
      label: 'suite',
      argv: ['bun', 'test'],
      report: () => {},
      deps: {
        held: () => null,
        ambientEnvironment: ambient,
        take: async () => ({
          status: 'granted',
          held: null,
          wrapper: [],
          memoryMb: null,
          release: async () => {},
        }),
        execute: captureExecute,
      },
    });
    expect(queueOnlyOutcome).toEqual({ status: 'ran', exitCode: 0 });

    expect(seen).toHaveLength(3);
    for (const scoped of [seen[0], seen[1]]) {
      expect(scoped?.KEEP_ME).toBe('1');
      expect(scoped?.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
      expect(scoped?.DBUS_SESSION_BUS_PID).toBeUndefined();
      expect(scoped?.DBUS_SESSION_BUS_WINDOWID).toBeUndefined();
      expect(scoped?.DBUS_STARTER_ADDRESS).toBeUndefined();
      expect(scoped?.DBUS_STARTER_BUS_TYPE).toBeUndefined();
    }
    expect(seen[0]?.[NODE_RUN_ENVIRONMENT]).toBe(JSON.stringify(HELD));
    expect(seen[2]?.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/0/bus');
  });

  test('inherited Bun inspector variables are stripped on cgroup-scoped, queue-only, unmanaged and observe-only runs while explicit additions win', async () => {
    const ambient = {
      PATH: '/usr/bin',
      KEEP_ME: 'kept',
      BUN_INSPECT: '1',
      BUN_INSPECT_CONNECT_TO: 'unix:///tmp/stale-inspector.sock',
      BUN_INSPECT_NOTIFY: 'unix:///tmp/stale-notify.sock',
      BUN_INSPECT_PRELOAD: '/tmp/inspector-preload.ts',
    };
    const seen: Record<string, string>[] = [];
    const captureExecute = async (
      _argv: readonly [string, ...string[]],
      environment: 'ambient' | { declared: Record<string, string> },
    ) => {
      if (environment === 'ambient') throw new Error('expected declared environment');
      seen.push(environment.declared);
      return 0;
    };

    expect(
      await runInNodePlace({
        label: 'suite',
        argv: ['bun', 'test'],
        report: () => {},
        deps: {
          held: () => null,
          ambientEnvironment: ambient,
          take: async () => granted([]),
          stop: async (scope) => ({ status: 'stopped', unit: scope.unit }),
          execute: captureExecute,
        },
      }),
    ).toEqual({ status: 'ran', exitCode: 0 });

    expect(
      await runInNodePlace({
        label: 'suite',
        argv: ['bun', 'test'],
        report: () => {},
        deps: {
          held: () => HELD,
          ambientEnvironment: ambient,
          execute: captureExecute,
        },
      }),
    ).toEqual({ status: 'ran', exitCode: 0 });

    expect(
      await runInNodePlace({
        label: 'suite',
        argv: ['bun', 'test'],
        report: () => {},
        deps: {
          held: () => null,
          ambientEnvironment: ambient,
          take: async () => ({
            status: 'granted',
            held: null,
            wrapper: [],
            memoryMb: null,
            release: async () => {},
          }),
          execute: captureExecute,
        },
      }),
    ).toEqual({ status: 'ran', exitCode: 0 });

    expect(
      await runInNodePlace({
        label: 'suite',
        argv: ['bun', 'test'],
        report: () => {},
        deps: {
          held: () => null,
          ambientEnvironment: ambient,
          take: async () => ({ status: 'unmanaged' }),
          execute: captureExecute,
        },
      }),
    ).toEqual({ status: 'ran', exitCode: 0 });

    const plan: Parameters<typeof runStepPlanInNodePlace>[0]['plan'] = {
      schema: 'run-step-plan/v1',
      steps: [{ name: 'test', argv: ['bun', 'test'] }],
    };
    const progressRoot = await tempRoot('step-plan-inspector-');
    expect(
      await runStepPlanInNodePlace({
        label: 'suite-plan',
        kind: 'test',
        projectId: 'example',
        plan,
        runtimeMaxSeconds: 60,
        observeOnly: true,
        progressRoot,
        report: () => {},
        deps: {
          ambientEnvironment: ambient,
          execute: captureExecute,
        },
      }),
    ).toEqual({ status: 'ran', exitCode: 0 });

    expect(
      await runStepPlanInNodePlace({
        label: 'suite-plan',
        kind: 'test',
        projectId: 'example',
        plan,
        runtimeMaxSeconds: 60,
        progressRoot,
        report: () => {},
        deps: {
          held: () => null,
          ambientEnvironment: ambient,
          take: async () => ({
            status: 'granted',
            held: null,
            wrapper: [],
            memoryMb: null,
            release: async () => {},
          }),
          execute: captureExecute,
        },
      }),
    ).toEqual({ status: 'ran', exitCode: 0 });

    expect(
      await runStepPlanInNodePlace({
        label: 'suite-plan',
        kind: 'test',
        projectId: 'example',
        plan,
        runtimeMaxSeconds: 60,
        progressRoot,
        report: () => {},
        deps: {
          held: () => HELD,
          ambientEnvironment: {
            ...ambient,
            DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus',
          },
          execute: captureExecute,
        },
      }),
    ).toEqual({ status: 'ran', exitCode: 0 });

    expect(seen).toHaveLength(7);
    expect(seen[6]?.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    for (const declared of seen) {
      expect(declared.KEEP_ME).toBe('kept');
      expect(declared.BUN_INSPECT).toBeUndefined();
      expect(declared.BUN_INSPECT_CONNECT_TO).toBeUndefined();
      expect(declared.BUN_INSPECT_NOTIFY).toBeUndefined();
      expect(declared.BUN_INSPECT_PRELOAD).toBeUndefined();
    }

    const overridden = runPlaceEnvironment(
      HELD,
      { BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:9229/explicit' },
      ambient,
    );
    if (overridden === 'ambient') throw new Error('expected declared environment');
    expect(overridden.declared.BUN_INSPECT_CONNECT_TO).toBe(
      'ws://127.0.0.1:9229/explicit',
    );
    expect(overridden.declared.BUN_INSPECT).toBeUndefined();
    expect(overridden.declared.KEEP_ME).toBe('kept');
  });

  test('a refused run never starts the command', async () => {
    const node = recorded({ status: 'refused', message: FULL });
    expect(await node.run()).toEqual({ status: 'refused', message: FULL });
    expect(node.executed).toEqual([]);
  });

  test('a run started inside a run takes no second place', async () => {
    const node = recorded({ status: 'refused', message: FULL }, HELD);
    expect(await node.run(0)).toEqual({ status: 'ran', exitCode: 0 });
    expect(node.taken()).toBe(0);
    expect(node.executed.map((entry) => entry.argv)).toEqual([['bun', 'test']]);
  });

  test('a node that declares no envelope runs the command without enforcing resource limits', async () => {
    const node = recorded({ status: 'unmanaged' });
    expect(await node.run(0)).toEqual({ status: 'ran', exitCode: 0 });
    expect(node.lines).toEqual([
      '→ this node declares no run envelope: resource limits are not applied',
      expect.stringMatching(/^→ compiler places: \d \(/u),
      expect.stringMatching(/^→ run time: \d+\.\d s$/u),
    ]);
    expect(node.stopped).toEqual([]);
  });

  test('withNodeRunPlace unregisters its SIGINT listener on refused, unmanaged, thrown take and granted-after-SIGINT paths', async () => {
    const before = process.listenerCount('SIGINT');

    expect(
      await withNodeRunPlace({
        label: 'refused',
        inside: async () => 'inside',
        unmanaged: async () => 'unmanaged',
        granted: async () => 'granted',
        deps: {
          held: () => null,
          take: async () => ({ status: 'refused', message: FULL }),
        },
      }),
    ).toEqual({ status: 'refused', message: FULL });
    expect(process.listenerCount('SIGINT')).toBe(before);

    let listenersDuringUnmanaged = -1;
    expect(
      await withNodeRunPlace({
        label: 'unmanaged',
        inside: async () => 'inside',
        unmanaged: async () => {
          listenersDuringUnmanaged = process.listenerCount('SIGINT');
          return 'ok';
        },
        granted: async () => 'granted',
        deps: {
          held: () => null,
          take: async () => ({ status: 'unmanaged' }),
          namedRunDirectory: path.join(await tempRoot('test-run-place-'), 'named'),
        },
      }),
    ).toEqual({ status: 'done', value: 'ok' });
    expect(listenersDuringUnmanaged).toBe(before);
    expect(process.listenerCount('SIGINT')).toBe(before);

    await expect(
      withNodeRunPlace({
        label: 'thrown',
        inside: async () => 'inside',
        unmanaged: async () => 'unmanaged',
        granted: async () => 'granted',
        deps: {
          held: () => null,
          take: async () => {
            throw new Error('take-failed');
          },
        },
      }),
    ).rejects.toThrow('take-failed');
    expect(process.listenerCount('SIGINT')).toBe(before);

    /* An interruption that lands while the place is being granted: the place goes back, the work never starts. */
    const interrupts = manualInterrupts();
    const released: string[] = [];
    let grantedCalled = false;
    await expect(
      withNodeRunPlace({
        label: 'sigint-at-grant',
        inside: async () => 'inside',
        unmanaged: async () => 'unmanaged',
        granted: async () => {
          grantedCalled = true;
          return 'granted';
        },
        deps: {
          held: () => null,
          interrupts,
          take: async () => {
            interrupts.raise();
            return granted(released);
          },
        },
      }),
    ).rejects.toThrow('node-run-interrupted');
    expect(grantedCalled).toBe(false);
    expect(released).toEqual(['released']);
    expect(interrupts.listening()).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  test('withNodeRunPlace unregisters SIGTERM/SIGHUP listeners and finishes stop+release when real SIGTERM lands during teardown or queue wait', async () => {
    const beforeSigterm = process.listenerCount('SIGTERM');
    const beforeSighup = process.listenerCount('SIGHUP');
    expect(
      await withNodeRunPlace({
        label: 'listener-hygiene',
        inside: async () => 'inside',
        unmanaged: async () => 'unmanaged',
        granted: async () => 'ok',
        deps: {
          held: () => null,
          take: async () => granted([]),
          stop: async (scope) => ({ status: 'stopped', unit: scope.unit }),
        },
      }),
    ).toEqual({ status: 'done', value: 'ok' });
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup);

    const root = await tempRoot('sigterm-teardown-');
    const environment = { ...Bun.env };
    delete environment.DEVKIT_NODE_RUN;

    /* Real SIGTERM while stopping the scope must not kill the process before stop+release finish. */
    const stopping = path.join(root, 'stopping');
    const finish = path.join(root, 'finish');
    const teardownChild = spawnUnderTest(
      [
        process.execPath,
        '-e',
        `import { writeFile } from 'node:fs/promises';
import { withNodeRunPlace } from ${JSON.stringify(import.meta.resolve('../src/node/run-place.ts'))};
import { until } from ${JSON.stringify(untilModulePath)};
const events = [];
await withNodeRunPlace({
  label: 'sigterm-teardown',
  inside: async () => 'inside',
  unmanaged: async () => 'unmanaged',
  granted: async () => { events.push('granted'); return 'ok'; },
  deps: {
    held: () => null,
    take: async () => ({
      status: 'granted',
      held: { unit: 'devkit-run-0123456789ab.scope', manager: 'system', scratchBytes: 1024, cpuPercent: 100 },
      wrapper: ['systemd-run', '--scope', '--unit=devkit-run-0123456789ab.scope'],
      memoryMb: 512,
      release: async () => { events.push('release'); },
    }),
    stop: async (scope) => {
      events.push('stop-start');
      await writeFile(${JSON.stringify(stopping)}, '1');
      await until(() => Bun.file(${JSON.stringify(finish)}).exists());
      events.push('stop-done');
      return { status: 'stopped', unit: scope.unit };
    },
  },
});
console.log(JSON.stringify(events));`,
      ],
      { cwd: root, env: environment, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    );
    const teardownResult = collectProcess(teardownChild);
    try {
      await until(() => Bun.file(stopping).exists());
      teardownChild.kill('SIGTERM');
      await Bun.write(finish, '1');
      const { exitCode, stdout } = await teardownResult;
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.trim())).toEqual([
        'granted',
        'stop-start',
        'stop-done',
        'release',
      ]);
    } finally {
      await stopProcessGroup(teardownChild);
    }

    /* Real SIGTERM while waiting in line aborts take with TerminalCommandSignal so the waiter leaves cleanly. */
    const waiting = path.join(root, 'waiting');
    const queueChild = spawnUnderTest(
      [
        process.execPath,
        '-e',
        `import { writeFile } from 'node:fs/promises';
import { withNodeRunPlace } from ${JSON.stringify(import.meta.resolve('../src/node/run-place.ts'))};
try {
  await withNodeRunPlace({
    label: 'sigterm-in-queue',
    inside: async () => 'inside',
    unmanaged: async () => 'unmanaged',
    granted: async () => 'granted',
    deps: {
      held: () => null,
      take: ({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        void writeFile(${JSON.stringify(waiting)}, '1');
      }),
    },
  });
  process.exit(1);
} catch (error) {
  const isSigterm = error instanceof Error && error.name === 'TerminalCommandSignal' && 'signal' in error && error.signal === 'SIGTERM';
  process.exit(isSigterm ? 143 : 2);
}`,
      ],
      { cwd: root, env: environment, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    );
    const queueResult = collectProcess(queueChild);
    try {
      await until(() => Bun.file(waiting).exists());
      queueChild.kill('SIGTERM');
      expect((await queueResult).exitCode).toBe(143);
    } finally {
      await stopProcessGroup(queueChild);
    }
  });
});

describe('the devkit-run command line', () => {
  test('everything after -- is the command, word for word', () => {
    expect(
      parseRunArguments([
        '--label',
        'suite',
        '--kind',
        'test',
        '--wait',
        '900',
        '--',
        'bun',
        'test',
        '--wait',
      ]),
    ).toEqual({
      label: 'suite',
      kind: 'test',
      wait: { seconds: 900 },
      argv: ['bun', 'test', '--wait'],
    });
  });

  test('a run that names no kind is refused before it stands in any line', async () => {
    expect(() => parseRunArguments(['--label', 'suite', '--', 'true'])).toThrow(
      'run-kind-missing: --kind says what the run is, one of quality|gate|verify|release|build|test|acceptance',
    );
    let asked = 0;
    expect(
      await runNodePlaceCli(['--label', 'suite', '--', 'true'], {
        run: async () => {
          asked += 1;
          return { status: 'ran', exitCode: 0 };
        },
      }),
    ).toBe(64);
    expect(asked).toBe(0);
    expect(
      parseRunArguments([
        '--label',
        'suite',
        '--kind',
        'build',
        '--task',
        'example:2026-01-01-a-task.md',
        '--attempts',
        '3',
        '--',
        'true',
      ]),
    ).toEqual({
      label: 'suite',
      kind: 'build',
      task: 'example:2026-01-01-a-task.md',
      attempts: 3,
      argv: ['true'],
    });
  });

  test('each attempt of a failing command is a run of its own', async () => {
    const asked: unknown[] = [];
    const codes = [65, 65, 0];
    expect(
      await runNodePlaceCli(
        ['--label', 'build', '--kind', 'build', '--attempts', '3', '--', 'make'],
        {
          run: async (input) => {
            asked.push({ label: input.label, kind: input.kind, argv: input.argv });
            return { status: 'ran', exitCode: codes.shift() ?? 0 };
          },
        },
      ),
    ).toBe(0);
    /* Three runs, so three times in the node's line: the place is free between them. */
    expect(asked).toHaveLength(3);
    const refusedAfterFailure = [65];
    expect(
      await runNodePlaceCli(
        ['--label', 'build', '--kind', 'build', '--attempts', '2', '--', 'make'],
        {
          run: async () => {
            const code = refusedAfterFailure.shift();
            return code === undefined
              ? { status: 'refused', message: 'run-admission-full: …' }
              : { status: 'ran', exitCode: code };
          },
        },
      ),
    ).toBe(75);
  });

  test('observation is an option of the runner only before the separator', () => {
    expect(
      parseRunArguments([
        '--observe-only',
        '--label',
        'gate',
        '--kind',
        'test',
        '--',
        'bun',
        '--wait',
      ]),
    ).toEqual({
      label: 'gate',
      kind: 'test',
      observeOnly: true,
      argv: ['bun', '--wait'],
    });
    expect(
      parseRunArguments([
        '--label',
        'suite',
        '--kind',
        'test',
        '--',
        'bun',
        '--observe-only',
      ]),
    ).toEqual({ label: 'suite', kind: 'test', argv: ['bun', '--observe-only'] });
  });

  test.each([
    [['bun', 'test'], 'the command follows "--"'],
    [['--label', 'suite', '--kind', 'test', '--'], 'no command follows "--"'],
    [['--', 'bun'], '--label names the run'],
    [['--label', 'Suite!', '--kind', 'test', '--', 'bun'], 'refused: --label Suite!'],
    [
      ['--label', 'suite', '--kind', 'test', '--wait', 'soon', '--', 'bun'],
      'refused: --wait soon',
    ],
    [
      [
        '--label',
        'suite',
        '--kind',
        'test',
        '--observe-only',
        '--wait',
        '60',
        '--',
        'bun',
      ],
      '--observe-only takes no place',
    ],
    [
      ['--label', 'suite', '--kind', 'test', '--no-wait', '--wait', '60', '--', 'bun'],
      'one choice',
    ],
  ])('%j is a usage error', (args, reason) => {
    expect(() => parseRunArguments(args)).toThrow(reason);
  });

  test("a refused run exits 75, the command's own code passes through", async () => {
    expect(
      await runNodePlaceCli(['--label', 'suite', '--kind', 'test', '--', 'bun'], {
        run: async () => ({
          status: 'refused',
          message: FULL,
        }),
      }),
    ).toBe(75);
    expect(
      await runNodePlaceCli(['--label', 'suite', '--kind', 'test', '--', 'bun'], {
        run: async () => ({
          status: 'ran',
          exitCode: 9,
        }),
      }),
    ).toBe(9);
    expect(await runNodePlaceCli(['bun'])).toBe(64);
  });

  test('an interruption in the line for the place exits 130, and any other failure stays a failure', async () => {
    expect(
      await runNodePlaceCli(
        ['--label', 'suite', '--kind', 'test', '--wait', '60', '--', 'bun'],
        {
          run: async () => {
            throw new NodeRunInterruptedError();
          },
        },
      ),
    ).toBe(130);
    await expect(
      runNodePlaceCli(['--label', 'suite', '--kind', 'test', '--', 'bun'], {
        run: async () => {
          throw new Error('node-run-interrupted');
        },
      }),
    ).rejects.toThrow('node-run-interrupted');
  });
});
