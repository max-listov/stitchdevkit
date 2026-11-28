import { expect, test } from 'bun:test';
import { appendFile, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  boundNodeUpdateLog,
  NODE_UPDATE_LOG_KEPT_BYTES,
  NODE_UPDATE_LOG_MAX_BYTES,
} from '../src/node/update/scheduled-log.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';

const roots = temporaryRoots();
const limits = { maxBytes: 4096, keptBytes: 1024 };
const line = (index: number) => `{"schema":"node-update/v1","run":${index}}\n`;

test('a log past its bound keeps its last whole lines, and the open descriptor appends after them', async () => {
  const file = path.join(await roots('node-update-log-'), 'node-update.log');
  const lines = Array.from({ length: 400 }, (_, index) => line(index));
  await writeFile(file, lines.join(''));
  /* As launchd holds it: opened for appending before the job starts. */
  const held = await open(file, 'a');
  try {
    expect(await boundNodeUpdateLog(file, limits)).toBe('cut');
    const kept = await readFile(file, 'utf8');
    expect(kept.length).toBeLessThanOrEqual(limits.keptBytes);
    expect(kept.length).toBeGreaterThan(limits.keptBytes - line(399).length);
    expect(lines.join('').endsWith(kept)).toBe(true);
    expect(kept.startsWith('{"schema"')).toBe(true);
    await held.write(line(400));
    expect(await readFile(file, 'utf8')).toBe(kept + line(400));
  } finally {
    await held.close();
  }
});

test('a log within its bound is left as it is, and one that is not there is not created', async () => {
  const root = await roots('node-update-log-');
  const file = path.join(root, 'node-update.log');
  expect(await boundNodeUpdateLog(file, limits)).toBe('absent');
  expect(await stat(file).catch(() => null)).toBeNull();
  await appendFile(file, line(1).repeat(10));
  const before = await readFile(file, 'utf8');
  expect(await boundNodeUpdateLog(file, limits)).toBe('within');
  expect(await readFile(file, 'utf8')).toBe(before);
});

test('an update on a Mac cuts the log of its scheduled job before it does anything else', async () => {
  const targetRoot = await roots('node-update-log-');
  const where = {
    targetRoot,
    homeDirectory: '/Users/operator',
    platform: 'darwin',
  } satisfies Parameters<typeof hostAppsPlatformPaths>[0];
  const log = hostAppsPlatformPaths(where).updateLog ?? '';
  await mkdir(path.dirname(log), { recursive: true });
  const text = line(7).repeat(
    Math.ceil((NODE_UPDATE_LOG_MAX_BYTES + 1) / line(7).length),
  );
  await writeFile(log, text);
  /* A node with nothing bound ends at once; the log is cut all the same. */
  const result = await runNodeUpdate({ request: { mode: 'check' }, ...where });
  expect(result.status).toBe('unbound');
  const size = (await stat(log)).size;
  expect(size).toBeLessThanOrEqual(NODE_UPDATE_LOG_KEPT_BYTES);
  expect(size).toBeGreaterThan(NODE_UPDATE_LOG_KEPT_BYTES - line(7).length);
});
