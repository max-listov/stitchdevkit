import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { runFiniteCommand } from '../../src/command.ts';
import { CommandBoundError } from '../../src/command-error.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { checkReaderCatalog } from '../src/host-apps/reader-catalog-check.ts';
import { NODE_UPDATE_FAILURES_DIRECTORY } from '../src/node/update/failure-records.ts';
import { holdNodeSurface } from '../src/node/update/hold.ts';
import { NodeUpdateInstallFailed } from '../src/node/update/install-terminal.ts';
import {
  formatNodeLoad,
  isNodeUnderLoad,
  loadAdjustedTimeoutMs,
  type NodeLoadSnapshot,
  sampleNodeLoad,
} from '../src/node/update/load-budget.ts';
import {
  applyCandidateWithLoadRetry,
  isLoadRetryableInstallFailure,
  NODE_UPDATE_LOAD_RETRY_WINDOW_MS,
} from '../src/node/update/load-retry.ts';
import { describeNodeReleaseRollout } from '../src/node/update/presentation.ts';
import { readNodeUpdateScheduler } from '../src/node/update/scheduler-read.ts';
import {
  inferScheduledNextRunAt,
  nextCalendarUpdateAt,
  parseSystemdListTimersNext,
  parseSystemdNextElapse,
} from '../src/node/update/scheduler-schedule.ts';
import { renderNodeUpdateStatus } from '../src/node/update/status-presentation.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

const tempRoot = temporaryRoots();

const IDLE_LOAD: NodeLoadSnapshot = {
  load1: 1.2,
  load5: 1.0,
  load15: 0.9,
  cpus: 16,
  loadPerCpu: 1.2 / 16,
};

const SATURATED_LOAD: NodeLoadSnapshot = {
  load1: 181.4,
  load5: 176.2,
  load15: 174.0,
  cpus: 16,
  loadPerCpu: 181.4 / 16,
};

describe('release report for a node with an update timer', () => {
  test('nextCalendarUpdateAt advances to the next 15-minute slot strictly after now', () => {
    const at25 = new Date(2026, 11, 3, 21, 25, 42, 500);
    const next30 = new Date(nextCalendarUpdateAt(at25));
    expect(next30.getHours()).toBe(21);
    expect(next30.getMinutes()).toBe(30);
    expect(next30.getSeconds()).toBe(0);
    expect(next30.getMilliseconds()).toBe(0);

    const at45 = new Date(2026, 11, 3, 21, 45, 0, 1);
    const nextHour = new Date(nextCalendarUpdateAt(at45));
    expect(nextHour.getHours()).toBe(22);
    expect(nextHour.getMinutes()).toBe(0);
    expect(nextHour.getSeconds()).toBe(0);
  });

  test('parseSystemdNextElapse and parseSystemdListTimersNext parse explicit offsets/microseconds and reject ambiguous or empty values', () => {
    expect(parseSystemdNextElapse('Thu 2026-12-03 13:45:00 UTC\n')).toBe(
      '2026-12-03T13:45:00.000Z',
    );
    expect(parseSystemdNextElapse('Thu 2026-12-03 21:45:00 +0800')).toBe(
      '2026-12-03T13:45:00.000Z',
    );
    expect(parseSystemdNextElapse('Thu 2026-12-03 17:45:00 +04')).toBe(
      '2026-12-03T13:45:00.000Z',
    );
    expect(parseSystemdNextElapse('2026-12-03 08:45:00 -05')).toBe(
      '2026-12-03T13:45:00.000Z',
    );
    expect(parseSystemdNextElapse('n/a')).toBeNull();
    expect(parseSystemdNextElapse('')).toBeNull();
    expect(parseSystemdNextElapse('Thu 2026-12-03 21:45:00 MYT')).toBeNull();

    const targetInstant = Date.parse('2026-12-04T15:29:35.989Z');
    const targetUsec = targetInstant * 1000 + 447;
    expect(
      parseSystemdListTimersNext(
        JSON.stringify([
          {
            next: targetUsec,
            left: targetUsec,
            last: targetUsec - 900_000_000,
            passed: 428_273_778_440,
            unit: 'stitchdevkit-apps-update.timer',
            activates: 'stitchdevkit-apps-update.service',
          },
        ]),
        'stitchdevkit-apps-update.timer',
      ),
    ).toBe('2026-12-04T15:29:35.989Z');
    expect(
      parseSystemdListTimersNext(
        JSON.stringify([{ next: null, unit: 'stitchdevkit-apps-update.timer' }]),
        'stitchdevkit-apps-update.timer',
      ),
    ).toBeNull();
    expect(
      parseSystemdListTimersNext(
        JSON.stringify([{ next: targetUsec, unit: 'other.timer' }]),
        'stitchdevkit-apps-update.timer',
      ),
    ).toBeNull();
    expect(
      parseSystemdListTimersNext('not-json', 'stitchdevkit-apps-update.timer'),
    ).toBeNull();
  });

  test('readNodeUpdateScheduler exposes nextRunAt from list-timers JSON for monotonic timers, falls back to show --timestamp=utc, and returns null when inactive', async () => {
    const root = await tempRoot('devkit-scheduler-next-');
    const timerPath = path.join(
      root,
      'etc/systemd/system/stitchdevkit-apps-update.timer',
    );
    await mkdir(path.dirname(timerPath), { recursive: true });
    await writeFile(timerPath, '[Timer]\nOnBootSec=10min\nOnUnitActiveSec=900s\n');

    /* Primary path: real systemd monotonic timer returns empty NextElapseUSecRealtime, answered by list-timers --output=json. */
    const monotonicUsec = Date.parse('2026-12-04T15:29:35.989Z') * 1000 + 447;
    const monotonicCalls: string[][] = [];
    const monotonic = await readNodeUpdateScheduler({
      platform: 'linux',
      targetRoot: root,
      capture: async (input) => {
        monotonicCalls.push([...input.args]);
        if (input.args[0] === 'is-enabled')
          return { exitCode: 0, stdout: 'enabled\n', stderr: '' };
        if (input.args[0] === 'is-active')
          return { exitCode: 0, stdout: 'active\n', stderr: '' };
        if (input.args[0] === 'list-timers') {
          expect(input.args).toEqual([
            'list-timers',
            'stitchdevkit-apps-update.timer',
            '--output=json',
          ]);
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                next: monotonicUsec,
                left: monotonicUsec,
                last: monotonicUsec - 900_000_000,
                passed: 428_273_778_440,
                unit: 'stitchdevkit-apps-update.timer',
                activates: 'stitchdevkit-apps-update.service',
              },
            ]),
            stderr: '',
          };
        }
        if (input.args[0] === 'show') return { exitCode: 0, stdout: '\n', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    expect(monotonic.status).toBe('scheduled');
    expect(monotonic.nextRunAt).toBe('2026-12-04T15:29:35.989Z');
    expect(monotonicCalls.some((args) => args[0] === 'show')).toBe(false);

    /* Fallback path: when list-timers --output=json is unsupported, falls back to show --timestamp=utc (also accepting +04 offsets). */
    const fallbackShowArgs: string[][] = [];
    const fallback = await readNodeUpdateScheduler({
      platform: 'linux',
      targetRoot: root,
      capture: async (input) => {
        if (input.args[0] === 'is-enabled')
          return { exitCode: 0, stdout: 'enabled\n', stderr: '' };
        if (input.args[0] === 'is-active')
          return { exitCode: 0, stdout: 'active\n', stderr: '' };
        if (input.args[0] === 'list-timers')
          return { exitCode: 1, stdout: '', stderr: 'unrecognized option --output=json' };
        if (input.args[0] === 'show') {
          fallbackShowArgs.push([...input.args]);
          return {
            exitCode: 0,
            stdout: 'Thu 2026-12-03 17:45:00 +04\n',
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    expect(fallback.status).toBe('scheduled');
    expect(fallback.nextRunAt).toBe('2026-12-03T13:45:00.000Z');
    expect(fallbackShowArgs).toEqual([
      [
        'show',
        'stitchdevkit-apps-update.timer',
        '--property=NextElapseUSecRealtime',
        '--value',
        '--timestamp=utc',
      ],
    ]);

    const inactive = await readNodeUpdateScheduler({
      platform: 'linux',
      targetRoot: root,
      capture: async () => ({ exitCode: 3, stdout: 'inactive\n', stderr: '' }),
    });
    expect(inactive.status).toBe('inactive');
    expect(inactive.nextRunAt).toBeNull();
  });

  test('describeNodeReleaseRollout reports self-update time for status-only scheduled nodes and refuses to hide broken ones', () => {
    const now = new Date('2026-12-03T13:26:00.000Z');
    const scheduled = describeNodeReleaseRollout({
      label: 'edge-laptop',
      expectedVersion: '0.300.0',
      updateAccess: 'status-only',
      now,
      status: {
        installedVersion: '0.299.0',
        selfVerification: 'verified',
        hold: null,
        source: { kind: 'github-releases', repository: 'example/devkit' },
        automaticUpdates: {
          manager: 'launchd',
          status: 'scheduled',
          intervalSeconds: 900,
          nextRunAt: '2026-12-03T13:30:00.000Z',
        },
        lastUpdate: null,
      },
    });
    expect(scheduled).toEqual({
      state: 'self-updating',
      nextRunAt: '2026-12-03T13:30:00.000Z',
      line: 'edge-laptop 0.299.0 → 0.300.0: will update itself at 2026-12-03T13:30:00.000Z',
    });
    expect(scheduled.line).not.toContain('not permitted');

    /* Backward compatibility: an earlier node without `nextRunAt` still projects its launchd slot. */
    const legacyNode = describeNodeReleaseRollout({
      label: 'edge-laptop',
      expectedVersion: '0.300.0',
      updateAccess: 'status-only',
      now,
      status: {
        installedVersion: '0.299.0',
        selfVerification: 'verified',
        hold: null,
        source: { kind: 'github-releases', repository: 'example/devkit' },
        automaticUpdates: {
          manager: 'launchd',
          status: 'scheduled',
          intervalSeconds: 900,
        },
        lastUpdate: null,
      },
    });
    expect(legacyNode.state).toBe('self-updating');
    expect(legacyNode.nextRunAt).not.toBeNull();
    expect(legacyNode.line).toContain('will update itself at ');

    /* Negative controls: inactive timer, missing source, or active hold must not claim self-update. */
    const inactive = describeNodeReleaseRollout({
      label: 'edge-laptop',
      expectedVersion: '0.300.0',
      updateAccess: 'status-only',
      now,
      status: {
        installedVersion: '0.299.0',
        selfVerification: 'verified',
        hold: null,
        source: { kind: 'github-releases', repository: 'example/devkit' },
        automaticUpdates: {
          manager: 'launchd',
          status: 'inactive',
          intervalSeconds: 900,
          nextRunAt: null,
        },
      },
    });
    expect(inactive.state).toBe('manual-required');
    expect(inactive.line).toContain('automatic updates inactive');
    expect(inactive.line).toContain('remote update is not permitted');

    const held = describeNodeReleaseRollout({
      label: 'edge-laptop',
      expectedVersion: '0.300.0',
      updateAccess: 'status-only',
      now,
      status: {
        installedVersion: '0.299.0',
        selfVerification: 'verified',
        hold: { reason: 'debugging' },
        source: { kind: 'github-releases', repository: 'example/devkit' },
        automaticUpdates: {
          manager: 'launchd',
          status: 'scheduled',
          intervalSeconds: 900,
          nextRunAt: '2026-12-03T13:30:00.000Z',
        },
      },
    });
    expect(held.state).toBe('held');
    expect(held.line).toContain('held: debugging');

    /* systemd fallback projects from lastCheckedAt when nextRunAt is omitted. */
    expect(
      inferScheduledNextRunAt({
        scheduler: {
          status: 'scheduled',
          manager: 'systemd',
          intervalSeconds: 900,
        },
        lastCheckedAt: '2026-12-03T13:20:00.000Z',
        now,
      }),
    ).toBe('2026-12-03T13:35:00.000Z');
  });

  test('renderNodeUpdateStatus prints the next scheduled run time when present', () => {
    const rendered = renderNodeUpdateStatus(
      {
        schema: 'node-update-status/v1',
        binaryVersion: '0.301.0',
        configured: true,
        installationState: 'installed-configured',
        installedVersion: '0.300.0',
        freshness: {
          schema: 'node-engine-freshness/v1',
          status: 'current',
          installedVersion: '0.300.0',
          authorityVersion: '0.300.0',
          authorityRevision: 1,
          authorityReleaseDigest: 'a'.repeat(64),
          checkedAt: '2026-12-03T13:26:00.000Z',
          detail: 'current',
        },
        hold: null,
        source: { kind: 'github-releases', repository: 'example/devkit' },
        automaticUpdates: {
          manager: 'launchd',
          unit: '/tmp/com.stitchdevkit.surface-update.plist',
          status: 'scheduled',
          intervalSeconds: 900,
          nextRunAt: '2026-12-03T13:30:00.000Z',
          detail: 'loaded',
        },
        selfVerification: 'verified',
        proof: null,
        lastUpdate: null,
        lastReceipt: 'missing',
      },
      { now: Date.parse('2026-12-03T13:26:00.000Z'), timeZone: 'UTC' },
    );
    expect(rendered).toContain('every 15m · next 13:30 UTC, in 4m');
  });
});

describe('node update timeout scaling and in-window retry under host load', () => {
  test('loadAdjustedTimeoutMs leaves idle hosts unchanged and scales under saturation up to maxMs', () => {
    expect(isNodeUnderLoad(IDLE_LOAD)).toBe(false);
    expect(isNodeUnderLoad(SATURATED_LOAD)).toBe(true);
    expect(loadAdjustedTimeoutMs(5_000, { sample: IDLE_LOAD, maxMs: 30_000 })).toBe(
      5_000,
    );
    expect(loadAdjustedTimeoutMs(5_000, { sample: SATURATED_LOAD, maxMs: 30_000 })).toBe(
      20_000,
    );
    expect(
      loadAdjustedTimeoutMs(60_000, { sample: SATURATED_LOAD, maxMs: 240_000 }),
    ).toBe(240_000);
    const live = sampleNodeLoad({ loadavg: () => [32, 24, 18], cpuCount: () => 16 });
    expect(live.loadPerCpu).toBe(2);
    expect(formatNodeLoad(live)).toContain('load=32.00/24.00/18.00 cpus=16 (2.00/core)');
  });

  test('checkReaderCatalog passes an expanded timeout under load and fails with timeout under idle budget', async () => {
    const observedTimeouts: number[] = [];
    const slowRunner: typeof runFiniteCommand = async (input) => {
      observedTimeouts.push(input.timeoutMs ?? 0);
      if ((input.timeoutMs ?? 0) <= 5_000) {
        throw new CommandBoundError('timeout');
      }
      return {
        exitCode: 0,
        signal: null,
        descendantsStopped: false,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      };
    };

    /* Negative control: without load scaling (idle load), the 5 s bound fails with timeout. */
    await expect(
      checkReaderCatalog('/tmp/fake-reader', '/tmp/catalog.json', {
        sampleLoad: () => IDLE_LOAD,
        run: slowRunner,
      }),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ code: 'timeout' }),
    });

    /* Under load, timeout expands to 20 s and the same slow catalog check succeeds. */
    await expect(
      checkReaderCatalog('/tmp/fake-reader', '/tmp/catalog.json', {
        sampleLoad: () => SATURATED_LOAD,
        run: slowRunner,
      }),
    ).resolves.toBeUndefined();
    expect(observedTimeouts).toEqual([5_000, 20_000]);
  });

  test('applyCandidateWithLoadRetry retries timeouts under load within one timer window and refuses non-timeout or idle failures', async () => {
    expect(
      isLoadRetryableInstallFailure(
        new NodeUpdateInstallFailed('not-run', new Error('timed out'), 'timeout'),
      ),
    ).toBe(true);
    expect(
      isLoadRetryableInstallFailure(
        new NodeUpdateInstallFailed('not-run', new Error('disk full'), 'enospc'),
      ),
    ).toBe(false);

    /* Negative control: a single attempt (no retry) fails on timeout under load. */
    const singleAttempt = applyCandidateWithLoadRetry({
      apply: async () => {
        throw new NodeUpdateInstallFailed('not-run', new Error('timed out'), 'timeout');
      },
      applyInput: {
        version: '2.0.0',
        suiteRoot: '/tmp/suite',
        targetRoot: '/tmp/target',
      },
      scratchRoot: '/tmp/scratch',
      beforeSwitch: async () => {},
      options: {
        maxAttempts: 1,
        sampleLoad: () => SATURATED_LOAD,
        sleep: async () => {},
      },
    });
    await expect(singleAttempt).rejects.toMatchObject({
      code: 'candidate-install-failed',
      qualifier: 'timeout-under-load',
    });

    /* Under load with retry enabled: attempt 1 times out, attempt 2 passes inside the timer window. */
    const scratchRoots: string[] = [];
    const delays: number[] = [];
    let clock = 0;
    const retried = await applyCandidateWithLoadRetry({
      apply: async (input) => {
        scratchRoots.push(input.scratchRoot);
        if (scratchRoots.length === 1) {
          clock += 151_800;
          throw new NodeUpdateInstallFailed('not-run', new Error('timed out'), 'timeout');
        }
        clock += 67_000;
        return { ok: true, detail: 'candidate installation verified' };
      },
      applyInput: {
        version: '2.0.0',
        suiteRoot: '/tmp/suite',
        targetRoot: '/tmp/target',
      },
      scratchRoot: '/tmp/scratch',
      beforeSwitch: async () => {},
      options: {
        maxAttempts: 3,
        windowMs: NODE_UPDATE_LOAD_RETRY_WINDOW_MS,
        baseDelayMs: 15_000,
        sampleLoad: () => SATURATED_LOAD,
        now: () => clock,
        sleep: async (ms) => {
          delays.push(ms);
          clock += ms;
        },
      },
    });
    expect(retried.attempts).toBe(2);
    expect(retried.recoveredFromLoad).toEqual(SATURATED_LOAD);
    expect(delays).toEqual([15_000]);
    expect(clock).toBeLessThan(NODE_UPDATE_LOAD_RETRY_WINDOW_MS);
    expect(scratchRoots).toEqual(['/tmp/scratch', '/tmp/scratch/retry-2']);
  });

  nodeUpdateTest(
    'runNodeUpdate recovers from an install timeout under artificial load within one timer window and logs load as the cause',
    async () => {
      const machine = await configured();
      const paths = hostAppsPlatformPaths({ targetRoot: machine.targetRoot });
      let attempts = 0;
      const reportedErrors: string[] = [];
      let clock = 0;

      const result = await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: machine.targetRoot,
        verify: verified,
        onError: (error) => reportedErrors.push(String(error)),
        loadRetry: {
          maxAttempts: 3,
          windowMs: NODE_UPDATE_LOAD_RETRY_WINDOW_MS,
          baseDelayMs: 15_000,
          sampleLoad: () => SATURATED_LOAD,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        },
        apply: async (input) => {
          attempts += 1;
          input.onStage?.('install', 'started');
          if (attempts === 1) {
            clock += 151_800;
            throw new NodeUpdateInstallFailed(
              'not-run',
              new Error('codesign timed out under load'),
              'timeout',
            );
          }
          const generation = path.join(paths.libraryRoot, input.version);
          await mkdir(generation, { recursive: true });
          const currentLink = path.join(paths.libraryRoot, 'current');
          await symlink(generation, `${currentLink}.next`);
          await rename(`${currentLink}.next`, currentLink);
          input.onStage?.('install', 'completed');
          return { ok: true, detail: 'candidate installation verified' };
        },
      });

      expect(attempts).toBe(2);
      expect(result.status).toBe('updated');
      expect(result.selfVerification).toBe('verified');
      expect(result.detail).toContain('succeeded on attempt 2 after node-load timeout');
      expect(result.detail).toContain('load=181.40/176.20/174.00 cpus=16');
      expect(reportedErrors.some((line) => line.includes('node-load:'))).toBe(true);

      /* Intermediate attempt failure is filed with measured host load and reason=node-load. */
      const failureDir = path.join(paths.stateRoot, NODE_UPDATE_FAILURES_DIRECTORY);
      const files = (await readdir(failureDir)).filter((name) =>
        name.includes('.install.'),
      );
      expect(files).toHaveLength(1);
      const recorded = await readFile(path.join(failureDir, files[0] ?? ''), 'utf8');
      expect(recorded).toContain(
        'host-load: load=181.40/176.20/174.00 cpus=16 (11.34/core) reason=node-load',
      );
      expect(recorded).toContain('retrying in 15s within timer window');
    },
  );

  nodeUpdateTest(
    'runNodeUpdate does not retry a timeout on an idle host and stops retrying if an operator places a hold during backoff',
    async () => {
      const idleMachine = await configured();
      let idleAttempts = 0;
      const idleResult = await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: idleMachine.targetRoot,
        verify: verified,
        loadRetry: {
          sampleLoad: () => IDLE_LOAD,
          sleep: async () => {},
        },
        apply: async (input) => {
          idleAttempts += 1;
          input.onStage?.('install', 'started');
          throw new NodeUpdateInstallFailed(
            'not-run',
            new Error('genuine timeout'),
            'timeout',
          );
        },
      });
      expect(idleAttempts).toBe(1);
      expect(idleResult.status).toBe('failed');
      expect(idleResult.detail).toBe('node-update-candidate-install-failed: timeout');

      const heldMachine = await configured();
      const heldPaths = hostAppsPlatformPaths({ targetRoot: heldMachine.targetRoot });
      let heldAttempts = 0;
      const heldResult = await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: heldMachine.targetRoot,
        verify: verified,
        loadRetry: {
          sampleLoad: () => SATURATED_LOAD,
          sleep: async () => {
            await holdNodeSurface({
              stateRoot: heldPaths.stateRoot,
              reason: 'operator paused during retry',
              version: null,
            });
          },
        },
        apply: async (input) => {
          heldAttempts += 1;
          input.onStage?.('install', 'started');
          throw new NodeUpdateInstallFailed(
            'not-run',
            new Error('timed out under load'),
            'timeout',
          );
        },
      });
      expect(heldAttempts).toBe(1);
      expect(heldResult.status).toBe('held');
    },
  );
});
