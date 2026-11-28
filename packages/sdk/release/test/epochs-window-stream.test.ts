import { beforeAll, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readEpochWindow } from '../src/epochs/window.ts';
import { LogSandbox } from './fixtures/epoch-log-files.ts';

const MEBIBYTE = 1024 * 1024;
const TARGET_BYTES = 200 * MEBIBYTE;
const DISTINCT_MESSAGES = 1500;
const BATCH_LINES = 2000;
/** Resident growth tolerated while reading: a table of 4096 keys and a few chunks, not the file. */
const MAX_RSS_GROWTH_BYTES = 200 * MEBIBYTE;
const FIRST_MS = Date.parse('2026-10-02T00:00:00.000Z');
const STEP_MS = 100;

/** One generated record: text, structured or a stack, each carrying values that must not matter. */
function recordOf(index: number): string {
  const stamp = new Date(FIRST_MS + index * STEP_MS).toISOString();
  const kind = index % DISTINCT_MESSAGES;
  const variable = `order ${index} user ${index * 7919}@example.org from 10.${index % 250}.${index % 200}.9 id 3f2b8a10-7c1d-4e2a-9b55-${String(index).padStart(12, '0')}`;
  if (index % 3 === 0) {
    const fields = {
      level: index % 2 ? 40 : 'info',
      msg: `handler ${kind} failed ${variable}`,
      status: 500 + (index % 3),
      time: FIRST_MS + index * STEP_MS,
    };
    return `${stamp}: ${JSON.stringify(fields)}\n`;
  }
  if (index % 11 === 0) {
    return `${stamp}: ERROR Error: stack ${kind} ${variable}\n    at run${kind} (/srv/app/dist/server.js:${index}:15)\n    at next (/srv/app/dist/server.js:9:9)\n`;
  }
  return `${stamp}: INFO message ${kind} ${variable}\n`;
}

async function generate(file: string): Promise<number> {
  const out = createWriteStream(file);
  let written = 0;
  let records = 0;
  while (written < TARGET_BYTES) {
    let batch = '';
    for (let line = 0; line < BATCH_LINES; line += 1) {
      batch += recordOf(records);
      records += 1;
    }
    written += Buffer.byteLength(batch);
    if (!out.write(batch)) await once(out, 'drain');
  }
  out.end();
  await once(out, 'finish');
  return records;
}

describe('a log far larger than memory is read in one streaming pass', () => {
  /* The sandbox outlives every test of the block: one 200 MiB log serves them all. */
  const tempRoot = temporaryRoots({ lifetime: 'file' });
  let box: LogSandbox;
  let file: string;
  let generated: number;

  beforeAll(async () => {
    box = await LogSandbox.create(tempRoot);
    file = path.join(box.root, 'huge.log');
    generated = await generate(file);
  }, 300_000);

  test('every record is counted and resident memory stays small', async () => {
    Bun.gc(true);
    const baseline = process.memoryUsage.rss();
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage.rss());
    }, 20);
    const started = performance.now();
    const result = await readEpochWindow({
      epochStart: '2026-10-01T00:00:00.000Z',
      windowFrom: '2026-10-02T00:00:00.000Z',
      to: '2026-10-30T00:00:00.000Z',
      sources: [{ id: 'huge', kind: 'app', files: [file] }],
    });
    const seconds = (performance.now() - started) / 1000;
    clearInterval(sampler);
    const source = result.sources[0];
    if (!source) throw new Error('no source');
    const growth = peak - baseline;
    console.info(
      `stream: ${(source.stats.bytesRead / MEBIBYTE).toFixed(0)} MiB, ${source.stats.recordsInEpoch} records, ${seconds.toFixed(1)} s, ` +
        `${(source.stats.bytesRead / MEBIBYTE / seconds).toFixed(1)} MiB/s, peak RSS ${(peak / MEBIBYTE).toFixed(0)} MiB (+${(growth / MEBIBYTE).toFixed(0)})`,
    );
    expect(source.status).toBe('complete');
    expect(source.stats.bytesRead).toBeGreaterThanOrEqual(TARGET_BYTES);
    expect(source.stats.recordsInEpoch).toBe(generated);
    expect(source.stats.untimestamped).toBe(0);
    expect(source.overflow.records).toBe(0);
    expect(growth).toBeLessThan(MAX_RSS_GROWTH_BYTES);
  }, 300_000);
});
