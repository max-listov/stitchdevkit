import { expect, test } from 'bun:test';
import type { WorkBackupIndex, WorkBackupStatus } from '../src/work-backup/contract.ts';
import { judgeFreshness, watchChecks } from '../src/work-backup/freshness.ts';
import { keptByTime, withSnapshots } from '../src/work-backup/retention.ts';

const HOUR = 3_600;
const START = Date.UTC(2030, 0, 1, 10);
const at = (hours: number) => new Date(START + hours * HOUR * 1000);
const store = 'keeper:/copies';

const status = (last: Partial<WorkBackupStatus['last']> = {}): WorkBackupStatus => ({
  schema: 'work-backup-status/v1',
  store,
  last: { at: at(0).toISOString(), outcome: 'saved', code: null, said: null, ...last },
  success: { at: at(0).toISOString(), snapshot: '20300101T100000000Z', awake: 1_000 },
});

const judge = (
  hours: number,
  awakeHours: number,
  given: WorkBackupStatus | null = status(),
  limit?: number,
) =>
  judgeFreshness({
    status: given,
    store,
    now: at(hours),
    awake: 1_000 + awakeHours * HOUR,
    hours: limit,
    awakeHours: 3,
  });

test('an old copy is an alarm by the hours the machine was awake', () => {
  expect(judge(2.9, 2.9)).toMatchObject({ ok: true, value: 2.9 });
  expect(judge(3.1, 3.1)).toMatchObject({ ok: false, value: 3.1 });
  /* A night asleep, then two days of it: the copy could not run yet, and the store has its own check of the age. */
  expect(judge(12, 1).ok).toBe(true);
  expect(judge(48, 0.1).ok).toBe(true);
  expect(judge(48, 0.1, status(), 24).ok).toBe(false);
});

test('a store out of reach is left to the check beside it, any other failure is an alarm', () => {
  const away = status({ outcome: 'failed', code: 'work-backup-store-unreachable' });
  const full = status({ outcome: 'failed', code: 'work-backup-quota' });
  expect(judge(30, 30, away).ok).toBe(true);
  expect(judge(30, 30, away, 24).ok).toBe(false);
  expect(judge(10, 10, full).ok).toBe(false);
});

test('what an observer sends on is short and names no path, and the machine itself still says it', () => {
  const said = `3 files could not be read, the first is /srv/work/one/${'long-name-'.repeat(20)}: EACCES`;
  const broken = status({ outcome: 'incomplete', code: 'work-backup-incomplete', said });
  const answers = [
    judge(10, 10, broken),
    judge(10, 10, broken, 5),
    judge(0, 0, { ...broken, success: null }),
    judge(1, 1, broken),
  ];
  for (const { message, lastTry } of answers) {
    expect(message.length).toBeLessThan(160);
    expect(message).not.toContain('/');
    expect(lastTry).toBe(said);
  }
  expect(answers[0]?.message).toContain('work-backup-incomplete');
});

test('the observer of the machine reads the answer itself, the one of the store the age of a file', () => {
  const { machine, store: beside } = watchChecks({
    machine: 'Laptop.local',
    storeFolder: '/copies',
    command: '/usr/local/bin/devkit',
    hours: 24,
  });
  expect(machine).toMatchObject({
    type: 'command',
    run: '/usr/local/bin/devkit backup check --json',
    parse: 'json',
    publishJsonResult: true,
    timeoutMs: 10_000,
  });
  expect(beside).toMatchObject({
    path: '/copies/last-success',
    mode: 'mtimeAge',
    maxAgeSec: 86_400,
  });
});

test('no copy, and a copy in another store, are an alarm at once', () => {
  expect(judge(0, 0, null)).toMatchObject({ ok: false, value: null });
  expect(judge(0, 0, { ...status(), store: 'other:/copies' }).ok).toBe(false);
});

test('a clock that began again counts what it shows and never more than went by', () => {
  const answer = (awake: number, hours: number) =>
    judgeFreshness({
      status: status(),
      store,
      now: at(hours),
      awake,
      awakeHours: 3,
    });
  expect(answer(500, 5).ok).toBe(true);
  expect(answer(900, 0.1).awakeHours).toBe(0.1);
});

test('time keeps a day of hours, two weeks of days, eight weeks, and the last', () => {
  const entry = (hours: number, whole = true): WorkBackupIndex['snapshots'][number] => {
    const time = at(-hours).toISOString();
    const id = time.replace(/[-:.]/g, '');
    return { id, at: time, content: '0'.repeat(64), whole, packs: [id] };
  };
  const hourly = Array.from({ length: 100 * 24 }, (_, hours) => entry(hours)).reverse();
  const kept = keptByTime(hourly, at(0));
  expect(kept.at(-1)).toEqual(hourly.at(-1));
  const days = (from: number, to: number) =>
    kept.filter((one) => {
      const age = (START - Date.parse(one.at)) / 1000 / HOUR / 24;
      return age > from && age <= to;
    }).length;
  expect(days(-1, 1)).toBe(25);
  expect(days(1, 14)).toBeGreaterThanOrEqual(13);
  expect(days(1, 14)).toBeLessThanOrEqual(14);
  expect(days(14, 56)).toBeGreaterThanOrEqual(6);
  expect(days(14, 56)).toBeLessThanOrEqual(7);
  expect(days(56, 1_000)).toBe(0);

  /* Very old, and still the last ones there are. */
  const whole = entry(3_000);
  const broken = entry(2_900, false);
  expect(keptByTime([whole, broken], at(0))).toEqual([whole, broken]);

  const index: WorkBackupIndex = {
    schema: 'work-backup-index/v1',
    snapshots: [whole, broken],
    contents: { ['1'.repeat(64)]: whole.id, ['2'.repeat(64)]: broken.id },
  };
  expect(withSnapshots(index, [broken]).contents).toEqual({
    ['2'.repeat(64)]: broken.id,
  });
});
