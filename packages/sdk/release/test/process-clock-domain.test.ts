import { describe, expect, test } from 'bun:test';
import {
  type ReleaseProcessSnapshot,
  ReleaseProcessSnapshotSchema,
  readCompatibleProcessStartTime,
  sameInstance,
  sameProcessStartTime,
} from '../src/process/process-binding.ts';

const sha = 'a'.repeat(40);
const releaseRoot = `/srv/example/releases/${sha}`;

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
});
