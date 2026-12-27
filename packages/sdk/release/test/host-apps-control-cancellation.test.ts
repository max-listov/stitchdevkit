import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { runAppsConsole } from '../src/apps/console.ts';
import { withResidentReadAuthority } from '../src/apps/resident-authority.ts';
import { runStageCommand } from '../src/engine/command.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { ResidentNodeReadUnavailableError } from '../src/node/resident/socket-frame.ts';
import { writeSystemdScopeFixtureManifest } from './fixtures/host-apps-presentation.ts';

const tempRoot = temporaryRoots();

async function nativeFixture(
  options: {
    restartBehavior?: 'hang' | 'succeed-slow-probe';
    onRestart?: () => void;
  } = {},
) {
  const root = await tempRoot('apps-control-native-');
  const stateRoot = path.join(root, 'state');
  const catalogFile = path.join(stateRoot, 'catalog.json');
  await mkdir(stateRoot, { recursive: true });
  const pidFile = path.join(root, 'pid');
  const command = path.join(root, 'manager.ts');
  await writeFile(
    command,
    'await Bun.write(Bun.argv[2], String(process.pid)); setInterval(() => {}, 1000);\n',
  );
  const declared = await writeSystemdScopeFixtureManifest({
    runtimeRoot: path.join(root, 'runtime'),
    identity: {
      schemaVersion: 1,
      projectId: 'owned-control',
      deploymentId: 'primary',
      environment: 'development',
    },
    targets: [
      {
        kind: 'systemd',
        id: 'api',
        unit: 'owned-control-fixture.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 64, cpuPercent: 50 },
        operator: {
          app: 'owned-control-fixture',
          process: 'api',
          log: { kind: 'journal' },
          boot: {
            unitFragmentSha256: 'a'.repeat(64),
            executable: 'dist/server.js',
            cwd: '.',
            environmentFile: '.env',
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:49999/health',
              timeoutMs: 5_000,
            },
          },
        },
      },
    ],
  });
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: path.join(root, 'runtime'),
    manifest: declared.manifest,
  });
  let started = false;
  let cleaned = false;
  let observations = 0;
  const driver: HostAppsDriver = {
    async observe(unit) {
      observations += 1;
      return {
        unit,
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        result: 'success',
        pid: 410,
        invocationId: '0123456789abcdef0123456789abcdef',
        restarts: 0,
        activeEnterTimestampMonotonic: 1000,
        cpuUsageNSec: 1_000_000n,
        memoryCurrentBytes: 1_048_576,
        memoryPeakBytes: null,
        memoryHighBytes: null,
        memoryLimitBytes: null,
        cpuQuotaPercent: null,
        tasksCurrent: 1,
      };
    },
    async restart(_unit, callOptions) {
      started = true;
      options.onRestart?.();
      if (options.restartBehavior === 'succeed-slow-probe') return;
      try {
        await runStageCommand({
          command: process.execPath,
          args: [command, pidFile],
          cwd: root,
          descendants: 'terminate-after-leader',
          timeoutMs: callOptions?.timeoutMs ?? 15_000,
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
          output: { capture: { maxBytes: 4096 }, exit: 'require-zero' },
        });
      } finally {
        cleaned = true;
      }
    },
    async journal() {
      return { status: 'ok', lines: [], cursor: '' };
    },
    async proveBoot() {
      return true;
    },
    async start() {},
    async probe() {
      return false;
    },
  };
  const operator = createHostAppsOperator({
    catalogFile,
    driver,
    readUptimeSeconds: async () => 100,
  });
  return {
    root,
    pidFile,
    operator,
    observations: () => observations,
    started: () => started,
    cleaned: () => cleaned,
  };
}

/** The manager is a Bun of its own: on a loaded machine it starts in seconds, and the operation gives it five. */
async function ownedPid(file: string, startupMs = 4_000): Promise<number> {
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
      const pid = await ownedPid(f.pidFile, 10_000);
      process.kill(cli.pid, 'SIGINT');
      expect(await cli.exited).toBe(130);
      expect(await streamText(cli.stdout)).toContain('status: cancelled');
      expect(await streamText(cli.stderr)).toBe('');
      expect(isProcessRunning(pid)).toBe(false);
    } finally {
      await stopProcessGroup(cli);
      await cli.exited;
    }
  }, 20_000);

  test('pre-aborted invocation performs zero observations and zero manager actions', async () => {
    const f = await nativeFixture();
    const abort = new AbortController();
    abort.abort();
    expect(
      await f.operator.restart('owned-control-fixture', undefined, {
        signal: abort.signal,
      }),
    ).toEqual({
      status: 'cancelled',
      effect: 'not-started',
    });
    expect(f.observations()).toBe(0);
    expect(f.started()).toBe(false);
  });

  test('cancelling an accepted native manager invocation waits for child cleanup', async () => {
    const f = await nativeFixture();
    const abort = new AbortController();
    const task = f.operator.restart('owned-control-fixture', undefined, {
      signal: abort.signal,
      timeoutMs: 5_000,
    });
    const pid = await ownedPid(f.pidFile);
    abort.abort();
    expect(await task).toMatchObject({ status: 'cancelled', effect: 'unknown' });
    expect(f.cleaned()).toBe(true);
    expect(isProcessRunning(pid)).toBe(false);
  });

  test('readiness waiting is abortable and cannot retain a sleeping poll timer', async () => {
    const abort = new AbortController();
    const f = await nativeFixture({
      restartBehavior: 'succeed-slow-probe',
      onRestart: () => {
        // sleeps: the caller aborts while the readiness poll after restart is waiting.
        setTimeout(() => abort.abort(), 10);
      },
    });
    expect(
      await f.operator.restart('owned-control-fixture', undefined, {
        signal: abort.signal,
      }),
    ).toMatchObject({
      status: 'cancelled',
      effect: 'unknown',
    });
    expect(f.started()).toBe(true);
  });

  test('finite deadline cancels a native manager that never returns', async () => {
    const f = await nativeFixture();
    /*
     * The deadline has to leave the manager time to start and publish its pid, or a loaded machine
     * cancels it before it exists and the proof is about nothing: a manager started is one the
     * deadline then has to stop.
     */
    const deadlineMs = 3_000;
    const task = f.operator.restart('owned-control-fixture', undefined, {
      timeoutMs: deadlineMs,
    });
    const pid = await ownedPid(f.pidFile, deadlineMs);
    expect(await task).toMatchObject({ status: 'cancelled', effect: 'unknown' });
    expect(f.cleaned()).toBe(true);
    expect(isProcessRunning(pid)).toBe(false);
  });

  test('q immediately restores terminal, then waits for owning native cleanup without a late draw', async () => {
    const f = await nativeFixture();
    const operator = withResidentReadAuthority(f.operator, async () => {
      throw new ResidentNodeReadUnavailableError('absent');
    });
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
