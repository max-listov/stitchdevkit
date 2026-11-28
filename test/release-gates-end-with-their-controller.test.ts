import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  GATE_OWNER_ENDED_EXIT,
  gateOwnerWatchWrapper,
  watchGateOwner,
} from '../scripts/release-transaction/gate-owner-watch.ts';
import { captureCaller } from '../scripts/release-transaction/lifetime.ts';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import {
  collectProcess,
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from './fixtures/run-process.ts';
import { absentPath, temporaryRoots } from './fixtures/temp-root.ts';
import { until } from './fixtures/until.ts';

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);

/** A stand-in controller: a process the test can kill outright. */
function controller() {
  return spawnUnderTest(['/bin/cat'], {
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'ignore',
  });
}

async function gateCommand(root: string) {
  const started = path.join(root, 'started');
  const gone = path.join(root, 'gate-pid');
  return {
    started,
    argv: [
      '/bin/sh',
      '-c',
      'echo $$ > "$2"; : > "$1"; exec tail -f /dev/null',
      'gate',
      started,
      gone,
    ] satisfies [string, ...string[]],
    pid: async () => Number((await Bun.file(gone).text()).trim()),
  };
}

test('a controller killed outright stops its gates, returns its stands and stops the scope', async () => {
  const root = await roots('gate-owner-killed-');
  const owner = controller();
  const gate = await gateCommand(root);
  const recovered: string[] = [];
  const stopped: string[] = [];
  const lines: string[] = [];
  try {
    const watching = watchGateOwner({
      watch: {
        owner: await captureCaller(owner.pid),
        records: path.join(root, 'release-memory-pauses'),
        scope: { unit: 'devkit-run-000000000000.scope', manager: 'system' },
      },
      argv: gate.argv,
      report: (line) => lines.push(line),
      recover: async ({ records }) => {
        recovered.push(records);
        return [];
      },
      stopScope: async (scope) => {
        stopped.push(scope.unit);
        return { status: 'stopped', unit: scope.unit };
      },
    });
    await until(() => Bun.file(gate.started).exists());
    const gatePid = await gate.pid();
    owner.kill('SIGKILL');
    expect(await watching).toBe(GATE_OWNER_ENDED_EXIT);
    expect(() => process.kill(gatePid, 0)).toThrow();
    expect(recovered).toEqual([path.join(root, 'release-memory-pauses')]);
    expect(stopped).toEqual(['devkit-run-000000000000.scope']);
    expect(lines.join('\n')).toContain(
      `gate-owner-ended: the release controller (PID ${owner.pid}) is gone`,
    );
  } finally {
    await stopProcessGroup(owner);
  }
});

test('while the controller lives the gate status is the command’s own and nothing is stopped', async () => {
  const owner = controller();
  let touched = false;
  try {
    expect(
      await watchGateOwner({
        watch: {
          owner: await captureCaller(owner.pid),
          records: absentPath(await roots('gate-owner-live-'), 'release-memory-pauses'),
          scope: { unit: 'devkit-run-000000000000.scope', manager: 'system' },
        },
        argv: ['/bin/sh', '-c', 'exit 23'],
        recover: async () => {
          touched = true;
          return [];
        },
        stopScope: async (scope) => {
          touched = true;
          return { status: 'stopped', unit: scope.unit };
        },
      }),
    ).toBe(23);
    expect(touched).toBe(false);
  } finally {
    await stopProcessGroup(owner);
  }
});

nativeTest(
  'the real gate scope is gone after its controller is killed outright',
  async () => {
    const root = await roots('gate-owner-scope-');
    const owner = controller();
    const gate = await gateCommand(root);
    const unit = `devkit-run-${randomUUID().replaceAll('-', '').slice(0, 12)}.scope`;
    const scoped = spawnUnderTest(
      [
        'systemd-run',
        '--scope',
        '--quiet',
        `--unit=${unit}`,
        '--',
        ...gateOwnerWatchWrapper({
          owner: await captureCaller(owner.pid),
          records: path.join(root, 'release-memory-pauses'),
          scope: { unit, manager: 'system' },
        }),
        ...gate.argv,
      ],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    const result = collectProcess(scoped);
    try {
      await until(
        () => Bun.file(gate.started).exists(),
        30_000,
        'the gate starts in its scope',
      );
      const gatePid = await gate.pid();
      owner.kill('SIGKILL');
      await result;
      await until(
        async () =>
          (await runProcess(['systemctl', 'is-active', unit], '/')).stdout !== 'active',
        30_000,
        'the scope ends',
      );
      expect(() => process.kill(gatePid, 0)).toThrow();
    } finally {
      await stopProcessGroup(owner);
      await stopProcessGroup(scoped);
      await runProcess(['systemctl', 'stop', unit], '/');
    }
  },
);
