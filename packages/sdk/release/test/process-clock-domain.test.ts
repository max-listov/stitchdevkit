import { describe, expect, test } from 'bun:test';
import type { Pm2App } from '../src/adapters/pm2-definition.ts';
import { snapshots } from '../src/adapters/pm2-inspection.ts';
import {
  type ReleaseProcessSnapshot,
  ReleaseProcessSnapshotSchema,
  readCompatibleProcessStartTime,
  sameInstance,
  sameProcessStartTime,
} from '../src/process/process-binding.ts';
import { portableProject } from './fixtures/portable-project.ts';

const sha = 'a'.repeat(40);
const releaseRoot = `/srv/example/releases/${sha}`;
const stateRoot = '/srv/example/state';

function snapshot(
  startTime: ReleaseProcessSnapshot['startTime'],
): ReleaseProcessSnapshot {
  return ReleaseProcessSnapshotSchema.parse({
    pid: 42,
    restartCount: 0,
    startedAt: startTime?.status === 'known' ? startTime.value : 100,
    ...(startTime ? { startTime } : {}),
    status: 'online',
    cwd: `${releaseRoot}/services/api`,
    executable: `${releaseRoot}/services/api/dist/index.js`,
    releaseSha: sha,
    releaseRoot,
    definitionCanonical: true,
  });
}

describe('process snapshot clock domains', () => {
  test('keeps undeclared historical values unknown', () => {
    expect(readCompatibleProcessStartTime(snapshot(undefined))).toEqual({
      status: 'unknown',
      startTime: {
        status: 'unknown',
        reason: 'undeclared-clock-domain',
        rawValue: 100,
      },
    });
    expect(
      readCompatibleProcessStartTime({
        startedAt: 100,
        startTime: { domain: 'future' },
      }),
    ).toMatchObject({ status: 'unsupported', field: 'startTime' });
  });

  test('distinguishes monotonic values by boot identity', () => {
    const first = snapshot({
      status: 'known',
      value: 500_000,
      domain: 'monotonic',
      unit: 'microseconds',
      bootId: '11111111-1111-4111-8111-111111111111',
    });
    const sameBoot = snapshot({
      status: 'known',
      value: 500_000,
      domain: 'monotonic',
      unit: 'microseconds',
      bootId: '11111111-1111-4111-8111-111111111111',
    });
    const nextBoot = snapshot({
      status: 'known',
      value: 500_000,
      domain: 'monotonic',
      unit: 'microseconds',
      bootId: '22222222-2222-4222-8222-222222222222',
    });
    expect(sameProcessStartTime(first, sameBoot)).toBeTrue();
    expect(sameProcessStartTime(first, nextBoot)).toBeFalse();
    expect(sameProcessStartTime(first, snapshot(undefined))).toBeFalse();
    /* One comparison of «the same process» everywhere: equal pid, restart count and raw
     * `startedAt` across a reboot is another process, and an unproven clock proves nothing. */
    expect(first.startedAt).toBe(nextBoot.startedAt);
    expect(sameInstance(first, sameBoot)).toBeTrue();
    expect(sameInstance(first, nextBoot)).toBeFalse();
    expect(sameInstance(first, snapshot(undefined))).toBeFalse();
  });

  test('publishes PM2 uptime as Unix epoch milliseconds', async () => {
    const app: Pm2App = {
      name: 'example-api',
      pid: 42,
      pm2_env: {
        exec_interpreter: 'none',
        status: 'online',
        restart_time: 0,
        pm_uptime: 1_788_000_000_000,
        pm_cwd: `${releaseRoot}/services/api`,
        pm_exec_path: `${releaseRoot}/services/api/dist/index.js`,
        pm_out_log_path: `${stateRoot}/logs/api-out.log`,
        pm_err_log_path: `${stateRoot}/logs/api-error.log`,
        pm_log_path: `${stateRoot}/logs/api-combined.log`,
        RUNTIME_DATA_ROOT: stateRoot,
        DEVKIT_RELEASE_SHA: sha,
        DEVKIT_RELEASE_ROOT: releaseRoot,
        DEVKIT_RELEASE_STATE_ROOT: stateRoot,
      },
    };
    const result = await snapshots(
      {
        project: portableProject,
        sha,
        releaseRoot,
        currentLink: '/srv/example/current',
        stateRoot,
      },
      [app],
    );
    expect(result['example-api']?.startTime).toEqual({
      status: 'known',
      value: app.pm2_env.pm_uptime,
      domain: 'unix-epoch',
      unit: 'milliseconds',
    });
  });
});
