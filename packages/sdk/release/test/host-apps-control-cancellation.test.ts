import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { runAppsConsole } from '../src/apps/console.ts';
import { withResidentReadAuthority } from '../src/apps/resident-authority.ts';
import { runStageCommand, type StageCapture } from '../src/engine/command.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { ResidentNodeReadUnavailableError } from '../src/node/resident/socket-frame.ts';
import {
  pm2ControllerFixture,
  pm2OperatorFixture,
} from './fixtures/pm2-scoped-capture.ts';

const tempRoot = temporaryRoots();
const processFixture = {
  name: 'owned-control-fixture',
  pm_id: 7,
  pid: 410,
  monit: {},
  pm2_env: {
    status: 'online',
    restart_time: 0,
    pm_uptime: 1000,
    DEVKIT_RELEASE_SHA: 'a'.repeat(40),
    DEVKIT_RELEASE_ROOT: '/owned/fixture/release',
  },
};
const request = {
  processName: processFixture.name,
  expectedReleaseSha: processFixture.pm2_env.DEVKIT_RELEASE_SHA,
  expectedReleaseRoot: processFixture.pm2_env.DEVKIT_RELEASE_ROOT,
};
async function nativeFixture() {
  const root = await tempRoot('apps-control-native-');
  await mkdir(path.join(root, 'state'));
  const pidFile = path.join(root, 'pid');
  const command = path.join(root, 'manager.ts');
  await writeFile(
    command,
    'await Bun.write(Bun.argv[2], String(process.pid)); setInterval(() => {}, 1000);\n',
  );
  let started = false;
  let cleaned = false;
  const capture: StageCapture = async (input) => {
    if (input.args[0] === 'jlist')
      return { exitCode: 0, stdout: JSON.stringify([processFixture]), stderr: '' };
    started = true;
    try {
      return await runStageCommand({
        ...input,
        command: process.execPath,
        args: [command, pidFile],
      });
    } finally {
      cleaned = true;
    }
  };
  const operator = pm2OperatorFixture({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'pm2',
      nodeId: 'FIXTURE',
      environment: 'development',
      stateRoot: path.join(root, 'state'),
    }),
    capture,
  });
  return {
    root,
    pidFile,
    capture,
    operator,
    started: () => started,
    cleaned: () => cleaned,
  };
}
async function ownedPid(file: string, startupMs = 1_000): Promise<number> {
  const value = await untilRead(
    () => readFile(file, 'utf8').catch(() => ''),
    (text) => /^[1-9][0-9]+$/.test(text),
    startupMs,
    'Owned native manager did not publish pid',
  );
  return Number(value);
}
describe('owning restart cancellation', () => {
  test('one-shot CLI SIGINT reaches the owning native child and returns cancellation exit 130', async () => {
    const f = await nativeFixture();
    const cli = spawnUnderTest(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/apps-restart-cancellation-cli.ts'),
        f.root,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    try {
      // The cold CLI loads its application graph before starting the manager; this
      // bounds readiness, not cancellation latency or the manager's own deadline.
      const pid = await ownedPid(f.pidFile, 10_000);
      process.kill(cli.pid, 'SIGINT');
      expect(await cli.exited).toBe(130);
      expect(await streamText(cli.stdout)).toContain('status: cancelled');
      expect(await streamText(cli.stderr)).toBe('');
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await stopProcessGroup(cli);
      await cli.exited;
    }
  }, 20_000);
  test('pre-aborted invocation performs zero observations and zero manager actions', async () => {
    let calls = 0;
    const controller = pm2ControllerFixture({
      capture: async () => {
        calls++;
        return { exitCode: 0, stdout: '[]', stderr: '' };
      },
    });
    const abort = new AbortController();
    abort.abort();
    expect(await controller.restart(request, { signal: abort.signal })).toEqual({
      status: 'cancelled',
      effect: 'not-started',
    });
    expect(calls).toBe(0);
  });
  test('cancelling an accepted native manager invocation waits for child cleanup', async () => {
    const f = await nativeFixture();
    const abort = new AbortController();
    const task = pm2ControllerFixture({ capture: f.capture }).restart(request, {
      signal: abort.signal,
      timeoutMs: 5000,
    });
    const pid = await ownedPid(f.pidFile);
    abort.abort();
    expect(await task).toEqual({ status: 'cancelled', effect: 'unknown' });
    expect(f.cleaned()).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  });
  test('readiness waiting is abortable and cannot retain a sleeping poll timer', async () => {
    const abort = new AbortController();
    let mutated = false;
    const controller = pm2ControllerFixture({
      capture: async (input) => {
        if (input.args[0] === 'restart') {
          mutated = true;
          // sleeps: the caller aborts while the restart it asked for is still in flight.
          setTimeout(() => abort.abort(), 10);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: JSON.stringify([processFixture]), stderr: '' };
      },
    });
    expect(await controller.restart(request, { signal: abort.signal })).toEqual({
      status: 'cancelled',
      effect: 'unknown',
    });
    expect(mutated).toBe(true);
  });
  test('finite deadline cancels a native manager that never returns', async () => {
    const f = await nativeFixture();
    const task = pm2ControllerFixture({ capture: f.capture }).restart(request, {
      timeoutMs: 150,
    });
    const pid = await ownedPid(f.pidFile);
    expect(await task).toEqual({ status: 'cancelled', effect: 'unknown' });
    expect(f.cleaned()).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  });
  test('q immediately restores terminal, then waits for owning native cleanup without a late draw', async () => {
    const f = await nativeFixture();
    const base = createHostAppsOperator({
      catalogFile: path.join(f.root, 'absent-catalog.json'),
    });
    const operator = withResidentReadAuthority(
      { ...base, snapshot: f.operator.snapshot, restart: f.operator.restart },
      async () => {
        throw new ResidentNodeReadUnavailableError('absent');
      },
    );
    let output = '';
    let step = 0;
    const exit = await runAppsConsole({
      operator,
      write: (value) => {
        output += value;
      },
      refreshMs: 20,
      readKey: () => {
        if (!output.includes('owned-control-fixture')) return null;
        if (step === 0) {
          step++;
          return 'r';
        }
        if (step === 1) {
          step++;
          return 'y';
        }
        if (step === 2 && f.started()) {
          step++;
          return 'q';
        }
        return null;
      },
    });
    expect(exit).toBe(130);
    expect(f.cleaned()).toBe(true);
    const afterRestore = output.split('\u001b[?1049l').at(-1) ?? '';
    expect(afterRestore).not.toContain('\u001b[H');
    expect(afterRestore).toContain('apps restart: cancelled');
    expect(afterRestore).toContain('effect unknown');
  });
});
