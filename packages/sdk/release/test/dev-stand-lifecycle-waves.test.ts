import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { restartDevStand, upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { logsDevStand, statusDevStand } from '../src/dev-stand/observe.ts';
import { applyDevStand } from '../src/dev-stand/reconcile.ts';
import {
  createMockHost,
  defaultSnapshot,
  expectRefusalCode,
  makeSampleDeclaration,
} from './fixtures/dev-stand-launcher-host.ts';

describe('lifecycle waves, dynamic timeout, readiness fail-fast, pause holds, drift, and logs', () => {
  test('up auto-applies, starts providers before dependents, and down respects live running set + 310s dynamic timeout', async () => {
    const host = await createMockHost();
    const declaration = makeSampleDeclaration();

    const upResult = await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(upResult.applied).not.toBeNull();
    expect(upResult.startedWaves).toEqual([
      ['demo-app-api-dev.service'],
      ['demo-app-web-dev.service'],
    ]);
    expect(upResult.readyRoles).toEqual(['api', 'web']);

    // Mark both active; stopping only api while web is active must fail closed!
    host.snapshots.set(
      'demo-app-api-dev.service',
      defaultSnapshot('demo-app-api-dev.service', {
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        mainPid: 4201,
        memoryCurrentBytes: 256 * 1024 * 1024,
      }),
    );
    host.snapshots.set(
      'demo-app-web-dev.service',
      defaultSnapshot('demo-app-web-dev.service', {
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        mainPid: 4202,
      }),
    );
    await expectRefusalCode(
      () =>
        downDevStand({
          declaration,
          repoRoot: host.repoRoot,
          roles: ['api'],
          driver: host.driver,
        }),
      'dev-stand-dependency-refused',
    );

    // Mark web already stopped; stopping api alone must SUCCEED (no false retained-dependent!)
    host.snapshots.set(
      'demo-app-web-dev.service',
      defaultSnapshot('demo-app-web-dev.service', {
        loadState: 'loaded',
        activeState: 'inactive',
        subState: 'dead',
      }),
    );
    host.systemctlCalls.length = 0;
    const downApi = await downDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['api'],
      driver: host.driver,
    });
    expect(downApi.stoppedWaves).toEqual([['demo-app-api-dev.service']]);
    // api has stopTimeoutMs = 310_000 -> dynamic timeout must be 340_000ms!
    expect(host.systemctlCalls[0]).toEqual({
      args: ['stop', '--', 'demo-app-api-dev.service'],
      timeoutMs: 340_000,
    });

    // Restart executes down then up cleanly
    const restarted = await restartDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['api'],
      driver: host.driver,
      user: 'devuser',
    });
    expect(restarted.up.startedWaves).toEqual([['demo-app-api-dev.service']]);

    // Unknown role rejected
    await expectRefusalCode(
      () =>
        downDevStand({
          declaration,
          repoRoot: host.repoRoot,
          roles: ['does-not-exist'],
          driver: host.driver,
        }),
      'dev-stand-unknown-role',
    );
  });

  test('up fails fast immediately when unit enters failed or auto-restart during readiness polling', async () => {
    let probeCount = 0;
    const host = await createMockHost({
      probeHttp: async () => {
        probeCount += 1;
        return { ok: false, status: null };
      },
    });
    const declaration = makeSampleDeclaration();
    await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });

    host.snapshots.set(
      'demo-app-api-dev.service',
      defaultSnapshot('demo-app-api-dev.service', {
        loadState: 'loaded',
        activeState: 'activating',
        subState: 'auto-restart',
      }),
    );

    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: host.repoRoot,
          driver: host.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-readiness-failed',
    );
    expect(probeCount).toBe(0);

    // Readiness timeout exhaustion with deterministic advancing clock (no real sleeping)
    let fakeNowMs = Date.parse('2026-12-07T08:00:00.000Z');
    const timeoutHost = await createMockHost({
      now: () => new Date(fakeNowMs),
      sleep: async (ms) => {
        fakeNowMs += ms;
      },
      probeHttp: async () => ({ ok: false, status: 503 }),
    });
    const quickDecl = defineDevStand({
      id: 'timeout-app',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
          readiness: {
            kind: 'http',
            url: 'http://127.0.0.1:3999/health',
            timeoutMs: 1_000,
          },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration: quickDecl,
          repoRoot: timeoutHost.repoRoot,
          driver: timeoutHost.driver,
          user: 'devuser',
        }),
      'dev-stand-readiness-failed',
    );
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration: makeSampleDeclaration(),
          repoRoot: timeoutHost.repoRoot,
          driver: timeoutHost.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-command-failed',
    );
  });

  test('up guards against active heavy-run memory pause unless --force is passed, and status detects SHA-256 drift + pause hold', async () => {
    const host = await createMockHost({
      readMemoryPauses: async () => ({
        status: 'ok',
        observedAt: '2026-12-07T08:00:00.000Z',
        pauses: [
          {
            pid: 9999,
            stands: ['demo-app-api-dev.service'],
            pausedAt: '2026-12-07T07:59:00.000Z',
            returnedAt: null,
            state: 'active',
            admissionId: null,
            label: 'gates',
            project: 'stitchdevkit',
            kind: 'gate',
            reasons: { 'demo-app-api-dev.service': 'API dev watcher' },
            expectedDurationMs: null,
            expectedReturnAt: '2026-12-07T08:05:00.000Z',
          },
        ],
        history: [],
        configuredStands: [],
      }),
    });
    const declaration = makeSampleDeclaration();
    await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });

    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: host.repoRoot,
          driver: host.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-paused-by-run',
    );

    const forced = await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
      noApply: true,
      force: true,
    });
    expect(forced.warnings.some((line) => line.includes('--force'))).toBe(true);

    // Mutate one byte in installed unit (comment line) to prove full-file SHA-256 drift detection!
    const apiUnitPath = path.join(host.unitDir, 'demo-app-api-dev.service');
    const installedText = await readFile(apiUnitPath, 'utf8');
    await writeFile(apiUnitPath, `${installedText}# manual edit\n`);

    const status = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    const apiStatus = status.roles.find((entry) => entry.roleId === 'api');
    const webStatus = status.roles.find((entry) => entry.roleId === 'web');
    expect(apiStatus).toBeDefined();
    expect(webStatus).toBeDefined();
    if (!apiStatus || !webStatus) return;
    expect(apiStatus.unitFileState).toBe('drifted');
    expect(apiStatus.installedSha256).not.toBe(apiStatus.desiredSha256);
    expect(apiStatus.pausedByRun?.pid).toBe(9999);
    expect(webStatus.unitFileState).toBe('in-sync');
    expect(webStatus.pausedByRun).toBeNull();

    // Verify foreign & unsafe unitFileState reporting in status
    await writeFile(
      path.join(host.unitDir, 'demo-app-web-dev.service'),
      '[Unit]\nDescription=Foreign\n',
    );
    const foreignStatus = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(
      foreignStatus.roles.find((entry) => entry.roleId === 'web')?.unitFileState,
    ).toBe('foreign');
  });

  test('logs dispatches finite capture for non-follow and terminal runner for --follow', async () => {
    const host = await createMockHost();
    const declaration = makeSampleDeclaration();

    const captured = await logsDevStand({
      declaration,
      roles: ['api'],
      driver: host.driver,
      lines: 50,
    });
    expect(captured.followed).toBe(false);
    expect(captured.output).toBe('line-1\nline-2\n');
    expect(host.journalCaptureCalls).toEqual([
      ['-n', '50', '-u', 'demo-app-api-dev.service'],
    ]);

    const followed = await logsDevStand({
      declaration,
      driver: host.driver,
      follow: true,
    });
    expect(followed.followed).toBe(true);
    expect(host.journalFollowCalls).toEqual([
      [
        '-n',
        '100',
        '-f',
        '-u',
        'demo-app-api-dev.service',
        '-u',
        'demo-app-web-dev.service',
      ],
    ]);
  });
});
