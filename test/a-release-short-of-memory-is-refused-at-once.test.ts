import { expect, test } from 'bun:test';
import { admitReleaseHeadroom } from '../packages/sdk/release/src/node/memory/headroom-admission.ts';

test('a release short of memory pauses the stands and goes on when that frees enough', async () => {
  const readings = ['release-headroom-insufficient: 5.31 GiB available', null];
  const paused: string[] = [];
  await admitReleaseHeadroom({
    measure: async () => readings.shift() ?? null,
    pause: async (refusal) => {
      paused.push(refusal);
    },
  });
  expect(paused).toEqual(['release-headroom-insufficient: 5.31 GiB available']);
});

test('a release still short after the pause is refused at once, without waiting', async () => {
  const readings = [
    'release-headroom-insufficient: 5.31 GiB available',
    'release-headroom-insufficient: 6.10 GiB available',
  ];
  let reads = 0;
  await expect(
    admitReleaseHeadroom({
      measure: async () => {
        reads += 1;
        return readings.shift() ?? null;
      },
      pause: async () => {},
    }),
  ).rejects.toThrow('6.10 GiB available');
  expect(reads).toBe(2);
});

test('a release that holds the gates and not the command beside them pauses the stands and is never refused for it', async () => {
  const paused: string[] = [];
  let reads = 0;
  await admitReleaseHeadroom({
    measure: async () => {
      reads += 1;
      return null;
    },
    prefers: async () => '7.16 GiB available, 9.50 GiB needed for both',
    pause: async (reason) => {
      paused.push(reason);
    },
  });
  expect(paused).toEqual(['7.16 GiB available, 9.50 GiB needed for both']);
  /* The gates fit before the pause: nothing is read again, so nothing can refuse. */
  expect(reads).toBe(1);
});

test('a release with headroom pauses nothing', async () => {
  let paused = false;
  await admitReleaseHeadroom({
    measure: async () => null,
    prefers: async () => null,
    pause: async () => {
      paused = true;
    },
  });
  expect(paused).toBeFalse();
});
