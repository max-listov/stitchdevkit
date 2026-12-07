import { expect, test } from 'bun:test';
import { releaseMemoryLine } from '../scripts/status-release-memory.ts';

test('only root reads and returns paused stands; anyone else is told so', async () => {
  expect(await releaseMemoryLine({ uid: 1000 })).toEqual({
    subject: 'release memory',
    state: 'unknown',
    detail: 'read as root: development stands and their pause records are root-owned',
  });
});

test('the owner starts what a release left paused, and a pause it cannot judge is bad', async () => {
  const said = (lines: string[], started: string[]) =>
    releaseMemoryLine({
      uid: 0,
      records: '/srv/release-state/release-memory-pauses',
      recover: async (input) => {
        expect(input.records).toBe('/srv/release-state/release-memory-pauses');
        for (const line of lines) input.report(line);
        return started;
      },
      drift: async () => null,
    });
  expect(await said([], [])).toEqual({
    subject: 'release memory',
    state: 'ok',
    detail: 'no stand left paused by a release',
  });
  expect(
    await said(
      ['→ release memory: started stand-a again — the release that paused them'],
      ['stand-a'],
    ),
  ).toMatchObject({
    state: 'ok',
    detail: 'started stand-a again — the release that paused them',
  });
  expect(
    await said(
      [
        '→ release memory: stand-b paused … cannot be told running or gone; left paused (/x)',
      ],
      [],
    ),
  ).toMatchObject({ state: 'bad' });
  /* A returned stand started once more is said and not bad; one that fell again is. */
  expect(
    await said(
      ['→ release memory: started stand-d once more — returned by a release'],
      ['stand-d'],
    ),
  ).toMatchObject({
    state: 'ok',
    detail: 'started stand-d once more — returned by a release',
  });
  expect(
    await said(['→ release memory: stand-d left down — a release returned them'], []),
  ).toMatchObject({ state: 'bad' });
  /* A returned stand nobody has judged is not green: the line says what is not known. */
  for (const pending of [
    '→ release memory: stand-e returned at T, not judged yet (30 s after a return)',
    '→ release memory: stand-e returned at T, and PM2 cannot be read to judge them; the record is kept (/x)',
    '→ release memory: stand-e.service returned at T, and systemd cannot be read to judge them; the record is kept (/x)',
  ])
    expect(await said([pending], [])).toMatchObject({ state: 'unknown' });
  expect(
    await releaseMemoryLine({
      uid: 0,
      records: '/srv/release-state/release-memory-pauses',
      recover: async () => {
        throw new Error('release-memory-return-failed: stand-c');
      },
      drift: async () => null,
    }),
  ).toMatchObject({ state: 'bad', detail: 'release-memory-return-failed: stand-c' });
});

test('a list that names a stand PM2 does not hold is not green, and an app the list does not name is only said', async () => {
  const line = (absent: string[], unlisted: string[]) =>
    releaseMemoryLine({
      uid: 0,
      records: '/srv/release-state/release-memory-pauses',
      recover: async () => [],
      drift: async () => ({ absent, unlisted, said: 'the list and PM2 parted' }),
    });
  expect(await line(['stand-gone'], [])).toEqual({
    subject: 'release memory',
    state: 'unknown',
    detail: 'no stand left paused by a release; the list and PM2 parted',
  });
  expect(await line([], ['stand-new'])).toMatchObject({
    state: 'ok',
    detail: 'no stand left paused by a release; the list and PM2 parted',
  });
});

test('a node that declares no run policy pauses nothing, and says so in green', async () => {
  expect(await releaseMemoryLine({ uid: 0, records: null })).toEqual({
    subject: 'release memory',
    state: 'ok',
    detail: 'this node declares no run policy, so no run pauses a stand',
  });
});

test('systemd stand drift reports absent units as unknown and unlisted slice services as ok', async () => {
  const absentLine = await releaseMemoryLine({
    uid: 0,
    records: '/srv/release-state/release-memory-pauses',
    recover: async () => [],
    drift: async () => ({
      absent: ['dev-web.service'],
      unlisted: [],
      said: 'release-memory.json names dev-web.service, which systemd does not have loaded',
    }),
  });
  expect(absentLine).toEqual({
    subject: 'release memory',
    state: 'unknown',
    detail:
      'no stand left paused by a release; release-memory.json names dev-web.service, which systemd does not have loaded',
  });

  const unlistedLine = await releaseMemoryLine({
    uid: 0,
    records: '/srv/release-state/release-memory-pauses',
    recover: async () => [],
    drift: async () => ({
      absent: [],
      unlisted: ['dev-extra.service'],
      said: 'systemd slice dev-stands.slice holds dev-extra.service, which release-memory.json does not name and no release pauses',
    }),
  });
  expect(unlistedLine).toEqual({
    subject: 'release memory',
    state: 'ok',
    detail:
      'no stand left paused by a release; systemd slice dev-stands.slice holds dev-extra.service, which release-memory.json does not name and no release pauses',
  });
});
