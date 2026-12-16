import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import {
  measurePm2Mentions,
  Pm2RatchetSchema,
  packageFiles,
  pm2Mentions,
  RATCHET_FILE,
  ratchetFindings,
  repositoryRoot,
} from './fixtures/pm2-ratchet.ts';

test('the packages name PM2 nowhere outside release history and the ratchet stays at zero', async () => {
  const record = Pm2RatchetSchema.parse(JSON.parse(await readFile(RATCHET_FILE, 'utf8')));
  expect(packageFiles(repositoryRoot).length).toBeGreaterThan(1000);
  expect(record.files).toEqual({});
  const measured = await measurePm2Mentions(repositoryRoot);
  expect(ratchetFindings(measured, record.files)).toEqual([]);
});

test('a grown file, a new file, a shrunk file and a cleared file are each refused by name', () => {
  expect(
    ratchetFindings(
      { 'a.ts': 3, 'b.ts': 1, 'c.ts': 1, 'kept.ts': 2 },
      { 'a.ts': 2, 'c.ts': 4, 'd.ts': 5, 'kept.ts': 2 },
    ),
  ).toEqual([
    'a.ts: names PM2 3 times, the record allows 2',
    'b.ts: names PM2 1 times and is not in the record',
    'c.ts: names PM2 1 times, lower the record from 4',
    'd.ts: no longer names PM2, remove it from the record (was 5)',
  ]);
});

test('a mention is counted in any case and inside longer names', () => {
  expect(pm2Mentions("createPm2Supervisor('PM2', pm2Home)")).toBe(3);
  expect(pm2Mentions('systemd only')).toBe(0);
});
