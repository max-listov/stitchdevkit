import { describe, expect, test } from 'bun:test';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runPendingReleaseGc, scheduleReleaseGc } from '../src/engine/gc.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { runRelease } from '../src/engine/release.ts';
import { withKernelFileLock } from '../src/system/kernel-file-lock.ts';
import { readReleaseGcStatus } from './fixtures/release-gc-status.ts';
import { createReleaseFixture } from './project-fixture.ts';

const GcOperationEvidenceSchema = z.object({
  report: z.object({
    operations: z.array(
      z.object({ id: z.string(), durationMs: z.number().int().nonnegative() }),
    ),
    releaseInventoryEvidence: z.array(
      z.object({
        artifactId: z.string(),
        source: z.enum(['measured', 'durable-index']),
      }),
    ),
    inventoryClasses: z.array(
      z.object({
        class: z.string(),
        durationMs: z.number().int().nonnegative(),
        artifacts: z.number().int().nonnegative(),
        measuredArtifacts: z.number().int().nonnegative(),
        reusedArtifacts: z.number().int().nonnegative(),
      }),
    ),
  }),
});

/**
 * A quarter million entries, in a file of its own.
 *
 * The number is the assertion: the inventory walk has to stream rather than
 * hold a directory in memory, and nothing smaller demonstrates that. What was
 * wrong was where it lived. `bun test --parallel` schedules by file, so a suite
 * cannot finish before its slowest file, and this one test — 21 s of a 44 s
 * file — was most of the reason the whole suite took as long as it did. Moving
 * it changes no assertion and no coverage; it lets the scheduler run it beside
 * the rest instead of behind them.
 */
describe('release inventory streams rather than collects', () => {
  test('streams 250k entries once and reuses the indexed steady-state inventory', async () => {
    const fixture = await createReleaseFixture();
    await runRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    const staleSha = '4'.repeat(40);
    const staleCandidate = path.join(layout.releasesRoot, staleSha);
    await mkdir(layout.releasesRoot, { recursive: true });
    await runStageCommand({
      command: 'git',
      args: ['worktree', 'add', '--detach', staleCandidate, fixture.sha],
      cwd: fixture.repositoryRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const largeTree = path.join(staleCandidate, '.build-cache', 'large-release');
    await mkdir(largeTree, { recursive: true });
    const DIRECTORY_COUNT = 251;
    const FILES_PER_DIRECTORY = 1_000;
    const DIRECTORY_CONCURRENCY = 4;
    const FILE_CONCURRENCY = 32;
    let nextDirectory = 0;
    await Promise.all(
      Array.from({ length: DIRECTORY_CONCURRENCY }, async () => {
        while (nextDirectory < DIRECTORY_COUNT) {
          const directory = nextDirectory;
          nextDirectory += 1;
          const batch = path.join(largeTree, String(directory).padStart(3, '0'));
          await mkdir(batch);
          let nextEntry = 0;
          await Promise.all(
            Array.from({ length: FILE_CONCURRENCY }, async () => {
              while (nextEntry < FILES_PER_DIRECTORY) {
                const entry = nextEntry;
                nextEntry += 1;
                const handle = await open(
                  path.join(batch, String(entry).padStart(4, '0')),
                  'w',
                );
                await handle.close();
              }
            }),
          );
        }
      }),
    );

    await scheduleReleaseGc(fixture.options);
    await withKernelFileLock(path.join(layout.runtimeRoot, '.deploy.lock'), async () => {
      await runPendingReleaseGc(fixture.options);
    });
    expect((await readReleaseGcStatus(fixture.options)).latest[0]?.status).toBe(
      'pending',
    );
    expect(await pathExists(staleCandidate)).toBeTrue();

    await runPendingReleaseGc(fixture.options);
    const status = await readReleaseGcStatus(fixture.options);
    expect(status.latest[0]).toMatchObject({
      status: 'completed',
      outcome: 'completed',
      failureCode: null,
    });
    expect(await pathExists(staleCandidate)).toBeFalse();
    const intent = GcOperationEvidenceSchema.parse(
      JSON.parse(await readFile(layout.gcIntentPath, 'utf8')),
    );
    const removal = intent.report.operations.find(
      (operation) => operation.id === 'release-removal',
    );
    expect(removal?.durationMs).toBeLessThan(5_000);
    expect(
      intent.report.inventoryClasses.find((entry) => entry.class === 'release-root')
        ?.measuredArtifacts,
    ).toBeGreaterThan(0);

    await scheduleReleaseGc(fixture.options);
    const steadyStartedAt = Date.now();
    await runPendingReleaseGc(fixture.options);
    const steadyDurationMs = Date.now() - steadyStartedAt;
    const steady = GcOperationEvidenceSchema.parse(
      JSON.parse(await readFile(layout.gcIntentPath, 'utf8')),
    );
    expect(steadyDurationMs).toBeLessThan(60_000);
    expect(steady.report.releaseInventoryEvidence).toContainEqual({
      artifactId: fixture.sha,
      source: 'durable-index',
    });
    const steadyReleaseRoot = steady.report.inventoryClasses.find(
      (entry) => entry.class === 'release-root',
    );
    expect(steadyReleaseRoot?.reusedArtifacts).toBeGreaterThan(0);
    expect(steadyReleaseRoot?.artifacts).toBe(
      (steadyReleaseRoot?.measuredArtifacts ?? 0) +
        (steadyReleaseRoot?.reusedArtifacts ?? 0),
    );
    /*
     * The 250k-file fixture measures streaming and durable reuse, not shared-node
     * wall time. Keep the actual operation budgets above; this outer ceiling only
     * catches a hang while allowing a coverage worker to finish under I/O pressure.
     */
  }, 600_000);
});
