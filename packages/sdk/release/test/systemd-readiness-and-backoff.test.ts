import { expect, test } from 'bun:test';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  DEFAULT_SYSTEMD_RESTART_BACKOFF,
  effectiveSystemdRestartBackoff,
  SystemdManagedPolicySchema,
} from '../src/contract/systemd-policy.ts';
import { DevStandRoleSchema } from '../src/dev-stand/contract.ts';
import {
  systemdDurationUsec,
  systemdObservation,
} from '../src/host-apps/systemd-observation.ts';
import { roleLaunchAndBoundaryRefusals } from '../src/managed-application/managed-application-role-components.ts';
import { notifySystemd, notifySystemdReady } from '../src/runtime/systemd-notify.ts';
import { bindReleasedApplication } from '../src/runtime.ts';
import {
  renderRestartDirectives,
  renderServiceStartDirectives,
} from '../src/supervisor/systemd-unit-lifecycle.ts';

/*
 * How a unit says it has started and how it comes back, as the product renders, declares and reads
 * it; the native file `systemd-handshake-and-backoff-native.test.ts` runs both on systemd.
 */

const roots = temporaryRoots();

test('a unit without a handshake is started when forked; one with a handshake when it says so', () => {
  expect(renderServiceStartDirectives(undefined, 'main-process')).toEqual([
    'Type=simple',
  ]);
  /* The application is the main process of a release's unit: only it may say it is ready. */
  expect(renderServiceStartDirectives({ timeoutMs: 20_000 }, 'main-process')).toEqual([
    'Type=notify',
    'NotifyAccess=main',
    'TimeoutStartSec=20000ms',
  ]);
  /* A stand runs a package script, and the application is a child of it. */
  expect(renderServiceStartDirectives({ timeoutMs: 20_000 }, 'launched-child')).toContain(
    'NotifyAccess=all',
  );
});

test('a restart grows to a ceiling by default, a declared backoff replaces it, and a unit that never restarts carries none', () => {
  expect(DEFAULT_SYSTEMD_RESTART_BACKOFF).toEqual({ maxDelayMs: 60_000, steps: 5 });
  expect(renderRestartDirectives({ condition: 'on-failure', delayMs: 5_000 })).toEqual([
    'Restart=on-failure',
    'RestartSec=5000ms',
    'RestartSteps=5',
    'RestartMaxDelaySec=60000ms',
  ]);
  /* A delay above the default ceiling is its own ceiling: the default never shortens a delay. */
  expect(effectiveSystemdRestartBackoff({ delayMs: 90_000 })).toEqual({
    maxDelayMs: 90_000,
    steps: 5,
  });
  expect(
    renderRestartDirectives({
      condition: 'always',
      delayMs: 200,
      backoff: { maxDelayMs: 1_600, steps: 3 },
    }),
  ).toEqual([
    'Restart=always',
    'RestartSec=200ms',
    'RestartSteps=3',
    'RestartMaxDelaySec=1600ms',
  ]);
  expect(renderRestartDirectives({ condition: 'no', delayMs: 5_000 })).toEqual([
    'Restart=no',
  ]);
  expect(() =>
    renderRestartDirectives({
      condition: 'always',
      delayMs: 5_000,
      backoff: { maxDelayMs: 1_000, steps: 2 },
    }),
  ).toThrow('restart backoff maxDelayMs 1000 is shorter than the restart delay 5000ms');
});

test('a backoff whose ceiling is below its first delay is refused where it is declared', () => {
  const policy = {
    memoryHigh: 'memory-max',
    memorySwap: 'disabled',
    tasksMax: 128,
    oomPolicy: 'stop',
    killMode: 'mixed',
    startLimit: { intervalMs: 10_000, burst: 5 },
  };
  expect(
    SystemdManagedPolicySchema.safeParse({
      ...policy,
      restart: { condition: 'always', delayMs: 5_000, backoff: { maxDelayMs: 1_000 } },
    }).error?.issues.map((issue) => issue.message),
  ).toEqual([
    'restart.backoff.maxDelayMs is shorter than restart.delayMs: the delay would shrink instead of grow',
  ]);
  expect(
    SystemdManagedPolicySchema.parse({
      ...policy,
      restart: { condition: 'always', delayMs: 5_000, backoff: { maxDelayMs: 30_000 } },
    }).restart.backoff,
  ).toEqual({ maxDelayMs: 30_000, steps: 5 });
  const role = {
    id: 'api',
    command: { executable: 'bun', args: ['run', 'dev'] },
    memoryPause: { mode: 'keep', reason: 'the probe stand is never paused' },
  };
  expect(
    DevStandRoleSchema.safeParse({
      ...role,
      restartSec: 5,
      restartBackoff: { maxDelayMs: 1_000 },
    }).error?.issues.map((issue) => issue.message),
  ).toEqual([
    'restartBackoff.maxDelayMs is shorter than restartSec: the delay would shrink instead of grow',
  ]);
  expect(
    DevStandRoleSchema.parse({ ...role, handshake: { timeoutMs: 30_000 } }).handshake,
  ).toEqual({ timeoutMs: 30_000 });
});

test('systemd accepts a role that declares a handshake', () => {
  const roles = [
    { id: 'api', entrypoint: 'dist/api.js', handshake: { timeoutMs: 20_000 } },
  ];
  expect(roleLaunchAndBoundaryRefusals({ roles, outputs: ['dist'] })).toEqual([]);
});

test('the node reads the restart count, the next delay and the backoff of a unit', () => {
  /* systemd prints a grown delay in fractional milliseconds, which is a whole count of microseconds. */
  expect(systemdDurationUsec('928.317ms')).toBe(928_317);
  expect(systemdDurationUsec('0.1us')).toBeNull();
  const observed = systemdObservation(
    'api.service',
    new Map([
      ['NRestarts', ['3']],
      ['RestartUSec', ['200ms']],
      ['RestartUSecNext', ['1.6s']],
      ['RestartSteps', ['3']],
      ['RestartMaxDelayUSec', ['1.6s']],
    ]),
  );
  expect({
    restarts: observed.restarts,
    nextRestartDelayMs: observed.nextRestartDelayMs,
    restartSteps: observed.restartSteps,
    restartMaxDelayMs: observed.restartMaxDelayMs,
  }).toEqual({
    restarts: 3,
    nextRestartDelayMs: 1_600,
    restartSteps: 3,
    restartMaxDelayMs: 1_600,
  });
});

test('outside systemd nothing waits for the message, and a socket that is not one is named', async () => {
  expect(await notifySystemdReady({ NOTIFY_SOCKET: '' })).toEqual({
    status: 'not-supervised',
  });
  expect(await notifySystemd('READY=1', { NOTIFY_SOCKET: 'relative/socket' })).toEqual({
    status: 'failed',
    reason: 'NOTIFY_SOCKET is neither a path nor an abstract name: relative/socket',
  });
  const root = await roots('systemd-notify-absent-');
  const sent = await notifySystemd('READY=1', {
    NOTIFY_SOCKET: absentPath(root, 'notify'),
  });
  /* ENOENT: the socket is named and is not there, which is an error by name, not silence. */
  expect(sent).toEqual({
    status: 'failed',
    reason: `sendto ${absentPath(root, 'notify')} failed: errno 2`,
  });
});

const withPython = testRequiring(missingFrom(needs.linux(), needs.command('python3')));

withPython(
  'ready() of an application outside a release reaches the datagram socket it is addressed to',
  async () => {
    const root = await roots('systemd-notify-');
    const socket = path.join(root, 'notify');
    const received = path.join(root, 'received');
    const listener = spawnUnderTest(
      [
        'python3',
        '-c',
        [
          'import socket, sys',
          's = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)',
          's.bind(sys.argv[1])',
          "open(sys.argv[2] + '.ready', 'w').close()",
          's.settimeout(30)',
          "open(sys.argv[2], 'wb').write(s.recv(4096))",
        ].join('\n'),
        socket,
        received,
      ],
      { stdout: 'ignore', stderr: 'pipe' },
    );
    try {
      await until(
        () => Bun.file(`${received}.ready`).exists(),
        15_000,
        'the listener bound',
      );
      /* No release identity: a DEV stand's process, or any unit that waits for the message. */
      const application = bindReleasedApplication(
        {
          id: 'probe',
          getSnapshot() {
            throw new Error('a local application publishes no state');
          },
          subscribe: () => () => {},
        },
        { environment: { NOTIFY_SOCKET: socket }, onError() {} },
      );
      expect(application.mode).toBe('local');
      await application.ready();
      expect(await listener.exited).toBe(0);
      expect(await Bun.file(received).text()).toBe('READY=1');
    } finally {
      listener.kill();
      await runProcess(['rm', '-f', socket], '/');
    }
  },
);

const withNode = testRequiring(missingFrom(needs.command('node')));

withNode(
  'under Node a named socket is refused by name, not read as no socket at all',
  async () => {
    const script = `import { notifySystemdReady } from ${JSON.stringify(path.join(import.meta.dir, '../src/runtime/systemd-notify.ts'))};
console.log(JSON.stringify(await notifySystemdReady()));`;
    const named = await runProcess(['node', '--input-type=module', '-e', script], '/', {
      environment: { PATH: Bun.env.PATH ?? '', NOTIFY_SOCKET: '@devkit-probe-node' },
    });
    expect(JSON.parse(named.stdout)).toEqual({
      status: 'failed',
      reason:
        'Node is not supported: the systemd handshake is sent through bun:ffi, so run the application under Bun',
    });
    const unnamed = await runProcess(['node', '--input-type=module', '-e', script], '/', {
      environment: { PATH: Bun.env.PATH ?? '' },
    });
    expect(JSON.parse(unnamed.stdout)).toEqual({ status: 'not-supervised' });
  },
);
