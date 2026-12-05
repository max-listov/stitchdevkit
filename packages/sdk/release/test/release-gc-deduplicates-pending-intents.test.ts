import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { runPendingReleaseGc } from '../src/engine/gc.ts';
import { ReleaseGcIntentSchema } from '../src/engine/gc-status.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { releaseInventoryContentConcurrency } from '../src/engine/release-retention-inventory.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function nextCommit(publisherRoot: string, label: string): Promise<string> {
  const target = path.join(publisherRoot, 'gc-dedupe.txt');
  const previous = await readFile(target, 'utf8').catch(() => '');
  await writeFile(target, `${previous}${label}\n`);
  for (const args of [
    ['add', 'gc-dedupe.txt'],
    ['commit', '-m', label],
    ['push', 'origin', 'main'],
  ]) {
    await runStageCommand({
      command: 'git',
      args,
      cwd: publisherRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
  const head = await runStageCommand({
    command: 'git',
    args: ['rev-parse', 'HEAD'],
    cwd: publisherRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  return head.stdout.trim();
}

async function readProcessReadChars(): Promise<number | null> {
  if (process.platform !== 'linux') return null;
  try {
    const raw = await readFile('/proc/self/io', 'utf8');
    const match = /^rchar:\s+(\d+)$/mu.exec(raw);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function writePendingIntent(
  intentsRoot: string,
  sha: string,
  overrides: Partial<Parameters<typeof ReleaseGcIntentSchema.parse>[0]> = {},
): Promise<string> {
  await mkdir(intentsRoot, { recursive: true });
  const file = path.join(intentsRoot, `${sha}.json`);
  const intent = ReleaseGcIntentSchema.parse({
    schemaVersion: 1,
    intentId: randomUUID(),
    sha,
    abandonedSha: null,
    status: 'pending',
    requestedAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    failure: null,
    failureEvidence: null,
    failureCode: null,
    plan: null,
    transitions: [],
    report: null,
    ...overrides,
  });
  await writeFile(file, `${JSON.stringify(intent, null, 2)}\n`);
  return file;
}

describe('release GC deduplicates pending intents and bounds read concurrency', () => {
  test('bounds file-hash concurrency on 4 GiB hosts vs larger hosts', () => {
    expect(releaseInventoryContentConcurrency(3.8 * 1024 ** 3)).toBe(4);
    expect(releaseInventoryContentConcurrency(4 * 1024 ** 3)).toBe(4);
    expect(releaseInventoryContentConcurrency(6 * 1024 ** 3)).toBe(4);
    expect(releaseInventoryContentConcurrency(16 * 1024 ** 3)).toBe(8);
  });

  test('three pending intents failing on the same dirty retired worktree perform one disk scan instead of three and keep the non-empty unknown directory', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 1 });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    // Put a sizeable tracked-free payload + unknown non-empty ignored directory in the retired generation.
    const firstRoot = createReleaseLayout(first).releaseRoot;
    const payloadDir = path.join(firstRoot, 'vendor-payload');
    await mkdir(payloadDir, { recursive: true });
    const chunk = Buffer.alloc(1024 * 1024, 0x61); // 1 MiB per file -> 8 MiB measurable read volume
    for (let i = 0; i < 8; i += 1) {
      await writeFile(path.join(payloadDir, `blob-${i}.bin`), chunk);
    }

    const secondSha = await nextCommit(fixture.publisherRoot, 'second');
    const second = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: secondSha,
    });
    await runRelease(second);

    const layout = createReleaseLayout(second);
    // Clear intents created by runRelease so this test measures exactly 1 vs 3 pending intents.
    await rm(layout.gcIntentsRoot, { recursive: true, force: true });

    // Measure 1 pending intent failing on the unknown non-empty directory.
    const intent1 = await writePendingIntent(layout.gcIntentsRoot, '1'.repeat(40));
    const rcharBeforeSingle = await readProcessReadChars();
    await expect(runPendingReleaseGc(second)).rejects.toThrow(
      /unknown or dirty content/u,
    );
    const rcharAfterSingle = await readProcessReadChars();
    const singleIntentReadBytes =
      rcharBeforeSingle !== null && rcharAfterSingle !== null
        ? rcharAfterSingle - rcharBeforeSingle
        : null;

    // Now queue exactly 3 pending/failed intents over the exact same on-disk generations.
    const intent2 = await writePendingIntent(layout.gcIntentsRoot, '2'.repeat(40));
    const intent3 = await writePendingIntent(layout.gcIntentsRoot, '3'.repeat(40));
    const rcharBeforeTriple = await readProcessReadChars();
    await expect(runPendingReleaseGc(second)).rejects.toThrow(
      /Release GC finished with 3 failed intents/u,
    );
    const rcharAfterTriple = await readProcessReadChars();
    const tripleIntentReadBytes =
      rcharBeforeTriple !== null && rcharAfterTriple !== null
        ? rcharAfterTriple - rcharBeforeTriple
        : null;

    if (singleIntentReadBytes !== null && tripleIntentReadBytes !== null) {
      expect(singleIntentReadBytes).toBeGreaterThanOrEqual(8 * 1024 * 1024);
      // Must stay within ~1.4x of a single pass (never 3x = 24+ MiB).
      expect(tripleIntentReadBytes).toBeLessThan(singleIntentReadBytes * 1.5);
    }

    // Non-empty unknown directory and retired worktree stay untouched on disk.
    expect(await pathExists(path.join(payloadDir, 'blob-0.bin'))).toBe(true);

    // All three intents recorded the refusal cleanly.
    for (const file of [intent1, intent2, intent3]) {
      const parsed = ReleaseGcIntentSchema.parse(
        JSON.parse(await readFile(file, 'utf8')),
      );
      expect(parsed.status).toBe('failed');
      expect(parsed.failure).toContain('unknown or dirty content');
    }
  }, 120_000);

  test('positive control: three pending intents over clean retired generations complete in one pass while keeping serving generation', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 1 });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    const secondSha = await nextCommit(fixture.publisherRoot, 'second');
    const second = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: secondSha,
    });
    await runRelease(second);

    const layout = createReleaseLayout(second);
    await rm(layout.gcIntentsRoot, { recursive: true, force: true });
    const intentA = await writePendingIntent(layout.gcIntentsRoot, 'a'.repeat(40));
    const intentB = await writePendingIntent(layout.gcIntentsRoot, 'b'.repeat(40));
    const intentC = await writePendingIntent(layout.gcIntentsRoot, 'c'.repeat(40));

    await runPendingReleaseGc(second);

    // Retired first generation was removed; active second generation stayed on disk.
    expect(await pathExists(createReleaseLayout(first).releaseRoot)).toBe(false);
    expect(await pathExists(createReleaseLayout(second).releaseRoot)).toBe(true);

    // All 3 intents completed and share the single pass's report.
    const results = await Promise.all(
      [intentA, intentB, intentC].map(async (file) =>
        ReleaseGcIntentSchema.parse(JSON.parse(await readFile(file, 'utf8'))),
      ),
    );
    for (const result of results) {
      expect(result.status).toBe('completed');
      expect(result.report?.removedReleases).toBe(1);
    }
  }, 120_000);

  test('an interrupted running intent resumes safely on the next GC run alongside queued intents', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 1 });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    const secondSha = await nextCommit(fixture.publisherRoot, 'second');
    const second = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: secondSha,
    });
    await runRelease(second);

    const layout = createReleaseLayout(second);
    await rm(layout.gcIntentsRoot, { recursive: true, force: true });
    const interrupted = await writePendingIntent(layout.gcIntentsRoot, 'd'.repeat(40), {
      status: 'running',
      startedAt: new Date().toISOString(),
    });
    const queued = await writePendingIntent(layout.gcIntentsRoot, 'e'.repeat(40));

    await runPendingReleaseGc(second);

    expect(await pathExists(createReleaseLayout(first).releaseRoot)).toBe(false);
    expect(await pathExists(createReleaseLayout(second).releaseRoot)).toBe(true);
    for (const file of [interrupted, queued]) {
      const parsed = ReleaseGcIntentSchema.parse(
        JSON.parse(await readFile(file, 'utf8')),
      );
      expect(parsed.status).toBe('completed');
    }
  }, 120_000);
});
