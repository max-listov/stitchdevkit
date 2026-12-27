import { describe, expect, test } from 'bun:test';
import { chmod, lstat, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import type { BatchLandCheckSpec } from '../src/batch-land/checks.ts';
import { selectCheckPaths } from '../src/batch-land/checks.ts';
import { BatchLandReportSchema } from '../src/batch-land/contract.ts';
import { landPreparedBatch } from '../src/batch-land/land.ts';
import { prepareBatchLandManifest } from '../src/batch-land/prepare.ts';
import { writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();

describe('batch-land format checks, post-land checks and third-party-safe rollback', () => {
  test('formatCheck refuses unformatted staged files with format-refused before writing a single byte, and passes formatted copies', async () => {
    const work = await temp('batch-land-format-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedRoot = path.join(work, 'staged');
    const lockDir = path.join(work, 'locks');
    await writeBatchTree(checkoutRoot, { 'src/app.ts': 'export const value = 1;\n' });
    await writeBatchTree(stagedRoot, { 'src/app.ts': 'export const value=2;\n' });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const formatCheck: BatchLandCheckSpec = {
      name: 'format',
      argv: [
        process.execPath,
        '-e',
        'const fs = require("node:fs"); const bad = process.argv.slice(1).some((f) => fs.readFileSync(f, "utf8").includes("value=2")); process.exit(bad ? 1 : 0);',
      ],
      extensions: ['.ts'],
    };

    /* Both --check and apply refuse with format-refused and zero checkout writes. */
    const checkRefusal = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      check: true,
      formatCheck,
      lock: { lockDir },
    });
    expect(BatchLandReportSchema.parse(checkRefusal).status).toBe('format-refused');
    expect(checkRefusal.refusals.map((r) => r.code)).toEqual(['format-check-failed']);
    expect(checkRefusal.checks?.[0]?.status).toBe('failed');

    const applyRefusal = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      formatCheck,
      lock: { lockDir },
    });
    expect(BatchLandReportSchema.parse(applyRefusal).status).toBe('format-refused');
    expect(applyRefusal.landed.replaced).toEqual([]);
    expect(await readFile(path.join(checkoutRoot, 'src/app.ts'), 'utf8')).toBe(
      'export const value = 1;\n',
    );

    /* Positive control: formatted staged copy passes and lands cleanly. */
    await writeBatchTree(stagedRoot, { 'src/app.ts': 'export const value = 2;\n' });
    const cleanPrepared = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const okReport = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest: cleanPrepared.manifest,
      formatCheck,
      lock: { lockDir },
    });
    expect(BatchLandReportSchema.parse(okReport).status).toBe('ok');
    expect(okReport.checks?.[0]?.status).toBe('passed');
    expect(await readFile(path.join(checkoutRoot, 'src/app.ts'), 'utf8')).toBe(
      'export const value = 2;\n',
    );
  });

  test('postLandChecks failure rolls back unchanged files with monotonic utimes, removes unchanged adds, restores removes, preserves third-party edits/symlinks, and skips observers', async () => {
    const work = await temp('batch-land-rollback-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedRoot = path.join(work, 'staged');
    const lockDir = path.join(work, 'locks');
    const outsideFile = path.join(work, 'outside.txt');
    const observerMarker = path.join(work, 'observer-ran.txt');
    await writeFile(outsideFile, 'outside-secret\n');

    await writeBatchTree(checkoutRoot, {
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
      'src/c.ts': 'export const c = 1;\n',
      'src/removed.sh': '#!/bin/sh\necho old\n',
      'src/removed-recreated.ts': 'export const oldRecreated = true;\n',
    });
    await chmod(path.join(checkoutRoot, 'src/removed.sh'), 0o755);
    await writeBatchTree(stagedRoot, {
      'src/a.ts': 'export const a = 2;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 2;\n',
      'src/added/new-file.ts': 'export const added = 1;\n',
      'src/kept-added/third-party.ts': 'export const keptAdded = 1;\n',
    });

    const { manifest } = await prepareBatchLandManifest({
      checkoutRoot,
      stagedRoot,
      remove: ['src/removed.sh', 'src/removed-recreated.ts'],
    });
    const beforeMtimeA = (await lstat(path.join(checkoutRoot, 'src/a.ts'))).mtimeMs;

    const report = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
      postLandChecks: [
        {
          name: 'lint',
          argv: [
            process.execPath,
            '-e',
            'console.error("lint failed on", process.argv.slice(1).join(",")); process.exit(1);',
          ],
          extensions: ['.ts'],
        },
      ],
      observers: [
        {
          kind: 'command',
          argv: [
            process.execPath,
            '-e',
            `require("node:fs").writeFileSync(${JSON.stringify(observerMarker)}, "ran");`,
          ],
        },
      ],
      onEvent: async (event) => {
        if (event.phase !== 'before-post-checks') return;
        /* Simulate concurrent third-party modifications right before post-land checks fail. */
        await writeFile(
          path.join(checkoutRoot, 'src/b.ts'),
          'export const b = 999; // third-party\n',
        );
        await unlink(path.join(checkoutRoot, 'src/c.ts'));
        await symlink(outsideFile, path.join(checkoutRoot, 'src/c.ts'));
        await writeFile(
          path.join(checkoutRoot, 'src/kept-added/third-party.ts'),
          'export const keptAdded = 999;\n',
        );
        await writeFile(
          path.join(checkoutRoot, 'src/removed-recreated.ts'),
          'export const recreatedByOther = true;\n',
        );
      },
    });

    expect(BatchLandReportSchema.parse(report).status).toBe('check-failed-rolled-back');
    expect(report.refusals.map((r) => r.code)).toEqual(['post-land-check-failed']);
    expect(report.observerStatus).toBe('not-configured');
    expect(report.observations).toEqual([]);
    await expect(lstat(observerMarker)).rejects.toThrow();

    expect(report.rollback?.complete).toBe(false);
    expect(report.rollback?.restored).toEqual(['src/a.ts', 'src/removed.sh']);
    expect(report.rollback?.removedAdded).toEqual(['src/added/new-file.ts']);
    expect(report.rollback?.skippedThirdParty.map((entry) => entry.path)).toEqual([
      'src/b.ts',
      'src/c.ts',
      'src/kept-added/third-party.ts',
      'src/removed-recreated.ts',
    ]);
    expect(report.rollback?.failed).toEqual([]);

    /* Unchanged files restored byte-for-byte with original POSIX mode and strictly greater mtime. */
    expect(await readFile(path.join(checkoutRoot, 'src/a.ts'), 'utf8')).toBe(
      'export const a = 1;\n',
    );
    expect((await lstat(path.join(checkoutRoot, 'src/a.ts'))).mtimeMs).toBeGreaterThan(
      beforeMtimeA,
    );
    expect(report.touched.map((entry) => entry.path)).toEqual([
      'src/a.ts',
      'src/removed.sh',
    ]);
    expect(await readFile(path.join(checkoutRoot, 'src/removed.sh'), 'utf8')).toBe(
      '#!/bin/sh\necho old\n',
    );
    expect((await lstat(path.join(checkoutRoot, 'src/removed.sh'))).mode & 0o777).toBe(
      0o755,
    );
    /* Empty created dir for unchanged add was removed; third-party files and symlink target stayed intact. */
    await expect(lstat(path.join(checkoutRoot, 'src/added'))).rejects.toThrow();
    expect(await readFile(path.join(checkoutRoot, 'src/b.ts'), 'utf8')).toBe(
      'export const b = 999; // third-party\n',
    );
    expect((await lstat(path.join(checkoutRoot, 'src/c.ts'))).isSymbolicLink()).toBe(
      true,
    );
    expect(await readFile(outsideFile, 'utf8')).toBe('outside-secret\n');
    expect(
      await readFile(path.join(checkoutRoot, 'src/kept-added/third-party.ts'), 'utf8'),
    ).toBe('export const keptAdded = 999;\n');
    expect(
      await readFile(path.join(checkoutRoot, 'src/removed-recreated.ts'), 'utf8'),
    ).toBe('export const recreatedByOther = true;\n');
  });

  test('postLandChecks timeout triggers clean complete rollback, and remove-only or non-matching batches skip cleanly', async () => {
    const work = await temp('batch-land-timeout-skip-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedRoot = path.join(work, 'staged');
    const lockDir = path.join(work, 'locks');
    await writeBatchTree(checkoutRoot, {
      'src/item.ts': 'export const item = 1;\n',
      'db/schema.sql': 'SELECT 1;\n',
      'src/obsolete.ts': 'export const old = 1;\n',
    });
    await writeBatchTree(stagedRoot, {
      'src/item.ts': 'export const item = 2;\n',
    });

    const timeoutPrepared = await prepareBatchLandManifest({
      checkoutRoot,
      stagedRoot,
      paths: ['src/item.ts'],
    });
    const timedOutReport = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest: timeoutPrepared.manifest,
      lock: { lockDir },
      postLandChecks: [
        {
          name: 'slow-lint',
          argv: [process.execPath, '-e', 'setTimeout(() => {}, 10000);'],
          timeoutMs: 150,
        },
      ],
    });
    expect(BatchLandReportSchema.parse(timedOutReport).status).toBe(
      'check-failed-rolled-back',
    );
    expect(timedOutReport.checks?.[0]?.timedOut).toBe(true);
    expect(timedOutReport.rollback?.complete).toBe(true);
    expect(await readFile(path.join(checkoutRoot, 'src/item.ts'), 'utf8')).toBe(
      'export const item = 1;\n',
    );

    /* Remove-only and .sql-only batches skip .ts checks without spawning the command. */
    const markerPath = path.join(work, 'must-not-run.txt');
    const writeMarkerArgv: [string, ...string[]] = [
      process.execPath,
      '-e',
      `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "ran"); process.exit(1);`,
    ];

    const sqlStaged = path.join(work, 'staged-sql');
    await writeBatchTree(sqlStaged, { 'db/schema.sql': 'SELECT 2;\n' });
    const sqlPrepared = await prepareBatchLandManifest({
      checkoutRoot,
      stagedRoot: sqlStaged,
      remove: ['src/obsolete.ts'],
    });
    const sqlReport = await landPreparedBatch({
      checkoutRoot,
      stagedRoot: sqlStaged,
      manifest: sqlPrepared.manifest,
      lock: { lockDir },
      formatCheck: {
        name: 'ts-format',
        argv: writeMarkerArgv,
        extensions: ['.ts', '.tsx'],
      },
      postLandChecks: [
        {
          name: 'ts-lint',
          argv: writeMarkerArgv,
          extensions: ['.ts', '.tsx'],
        },
      ],
    });
    expect(BatchLandReportSchema.parse(sqlReport).status).toBe('ok');
    expect(sqlReport.checks?.map((c) => [c.name, c.status])).toEqual([
      ['ts-format', 'skipped-no-matching-paths'],
      ['ts-lint', 'skipped-no-matching-paths'],
    ]);
    await expect(lstat(markerPath)).rejects.toThrow();
  });

  test('refuses staged source mutated during beforeWriteChecks and skips ancestor-symlinked paths during rollback', async () => {
    const work = await temp('batch-land-security-edge-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedRoot = path.join(work, 'staged');
    const lockDir = path.join(work, 'locks');
    const outsideDir = path.join(work, 'outside-dir');
    await writeBatchTree(checkoutRoot, { 'src/app.ts': 'export const app = 1;\n' });
    await writeBatchTree(stagedRoot, { 'src/app.ts': 'export const app = 2;\n' });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const mutated = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
      beforeWriteChecks: [
        {
          name: 'mutate-staged',
          argv: [
            process.execPath,
            '-e',
            'require("node:fs").writeFileSync(process.argv[1], "export const app = 999;\\n");',
          ],
          passPaths: 'staged',
        },
      ],
    });
    expect(BatchLandReportSchema.parse(mutated).status).toBe('refused');
    expect(mutated.refusals.map((r) => [r.code, r.path])).toEqual([
      ['source-hash-mismatch', 'src/app.ts'],
    ]);
    expect(await readFile(path.join(checkoutRoot, 'src/app.ts'), 'utf8')).toBe(
      'export const app = 1;\n',
    );

    /* Ancestor directory swapped to an external symlink before rollback: outside file stays untouched. */
    await writeBatchTree(stagedRoot, { 'nested/leaf.ts': 'export const leaf = 2;\n' });
    await writeBatchTree(checkoutRoot, { 'nested/leaf.ts': 'export const leaf = 1;\n' });
    await writeBatchTree(outsideDir, { 'leaf.ts': 'export const leaf = 2;\n' });
    const ancestorPrep = await prepareBatchLandManifest({
      checkoutRoot,
      stagedRoot,
      paths: ['nested/leaf.ts'],
    });
    const ancestorReport = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest: ancestorPrep.manifest,
      lock: { lockDir },
      postLandChecks: [
        {
          name: 'fail-post',
          argv: [process.execPath, '-e', 'process.exit(1);'],
          passPaths: 'none',
        },
      ],
      onEvent: async (event) => {
        if (event.phase !== 'before-post-checks') return;
        await rm(path.join(checkoutRoot, 'nested'), { recursive: true, force: true });
        await symlink(outsideDir, path.join(checkoutRoot, 'nested'));
      },
    });
    expect(ancestorReport.status).toBe('check-failed-rolled-back');
    expect(ancestorReport.rollback?.complete).toBe(false);
    expect(ancestorReport.rollback?.skippedThirdParty.map((s) => s.path)).toEqual([
      'nested/leaf.ts',
    ]);
    expect(await readFile(path.join(outsideDir, 'leaf.ts'), 'utf8')).toBe(
      'export const leaf = 2;\n',
    );
  });

  test('selectCheckPaths prefixes leading-dash landed paths with ./ without inserting -- and AbortSignal during postLandChecks rolls back', async () => {
    const work = await temp('batch-land-dash-abort-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedRoot = path.join(work, 'staged');
    const lockDir = path.join(work, 'locks');

    const candidates = {
      realCheckout: checkoutRoot,
      realStaged: stagedRoot,
      writePaths: ['-flag.ts', 'src/normal.ts'],
      removePaths: ['-removed.ts'],
    };
    const landed = selectCheckPaths(
      { name: 'lint', argv: ['tool'], passPaths: 'landed' },
      'post-land',
      candidates,
    );
    expect(landed.matchedRelativePaths).toEqual(['-flag.ts', 'src/normal.ts']);
    expect(landed.passedArgs).toEqual(['./-flag.ts', 'src/normal.ts']);
    expect(landed.passedArgs).not.toContain('--');

    const allChanged = selectCheckPaths(
      { name: 'lint', argv: ['tool'], passPaths: 'all-changed' },
      'post-land',
      candidates,
    );
    expect(allChanged.passedArgs).toEqual([
      './-flag.ts',
      'src/normal.ts',
      './-removed.ts',
    ]);

    const staged = selectCheckPaths(
      { name: 'fmt', argv: ['tool'], passPaths: 'staged' },
      'before-write',
      candidates,
    );
    expect(staged.passedArgs).toEqual([
      path.join(stagedRoot, '-flag.ts'),
      path.join(stagedRoot, 'src', 'normal.ts'),
    ]);

    /* End-to-end AbortSignal during postLandChecks rolls back replaced, added, and removed files and rethrows. */
    await writeBatchTree(checkoutRoot, {
      '-flag.ts': 'export const flag = 1;\n',
      'src/old.ts': 'export const old = 1;\n',
    });
    await writeBatchTree(stagedRoot, {
      '-flag.ts': 'export const flag = 2;\n',
      'src/new/added.ts': 'export const added = 1;\n',
    });
    const beforeMtime = (await lstat(path.join(checkoutRoot, '-flag.ts'))).mtimeMs;
    const { manifest } = await prepareBatchLandManifest({
      checkoutRoot,
      stagedRoot,
      remove: ['src/old.ts'],
    });
    const startedMarker = path.join(work, 'post-check-started.txt');
    const abort = new AbortController();
    const runPromise = landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
      signal: abort.signal,
      postLandChecks: [
        {
          name: 'abortable-check',
          argv: [
            process.execPath,
            '-e',
            `require("node:fs").writeFileSync(${JSON.stringify(startedMarker)}, JSON.stringify(process.argv.slice(1))); setTimeout(() => {}, 30000);`,
          ],
          passPaths: 'landed',
        },
      ],
    });

    await until(() => Bun.file(startedMarker).exists());
    expect(JSON.parse(await readFile(startedMarker, 'utf8'))).toContain('./-flag.ts');
    abort.abort(new Error('operator cancelled post-check'));

    await expect(runPromise).rejects.toThrow();
    expect(await readFile(path.join(checkoutRoot, '-flag.ts'), 'utf8')).toBe(
      'export const flag = 1;\n',
    );
    expect((await lstat(path.join(checkoutRoot, '-flag.ts'))).mtimeMs).toBeGreaterThan(
      beforeMtime,
    );
    expect(await readFile(path.join(checkoutRoot, 'src/old.ts'), 'utf8')).toBe(
      'export const old = 1;\n',
    );
    await expect(lstat(path.join(checkoutRoot, 'src/new/added.ts'))).rejects.toThrow();
  });
});
