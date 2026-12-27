import { describe, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  type BatchLandManifest,
  BatchLandReportSchema,
} from '../src/batch-land/contract.ts';
import { type BatchLandEvent, landPreparedBatch } from '../src/batch-land/land.ts';
import { prepareBatchLandManifest } from '../src/batch-land/prepare.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { writeFileExactMode } from '../src/exact-mode-file.ts';
import { listBatchTempArtifacts, writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();

describe('landPreparedBatch preflight, atomic commit and race controls', () => {
  test('refuses entire batch on live hash drift, add collision or source drift with zero bytes modified', async () => {
    const checkoutRoot = await temp('batch-refuse-checkout-');
    const stagedRoot = await temp('batch-refuse-staged-');
    const lockDir = await temp('batch-refuse-locks-');

    await writeBatchTree(checkoutRoot, {
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
    });
    await writeBatchTree(stagedRoot, {
      'src/a.ts': 'export const a = 2;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 2;\n',
    });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });

    // Modify one live file after prepare: entire batch must refuse untouched.
    await writeFile(path.join(checkoutRoot, 'src/b.ts'), 'export const b = 999;\n');
    const driftReport = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
    });
    expect(BatchLandReportSchema.parse(driftReport).status).toBe('refused');
    expect(driftReport.refusals.map((r) => [r.code, r.path])).toEqual([
      ['target-hash-mismatch', 'src/b.ts'],
    ]);
    expect(await readFile(path.join(checkoutRoot, 'src/a.ts'), 'utf8')).toBe(
      'export const a = 1;\n',
    );
    expect(await readFile(path.join(checkoutRoot, 'src/b.ts'), 'utf8')).toBe(
      'export const b = 999;\n',
    );
    expect(await Bun.file(path.join(checkoutRoot, 'src/c.ts')).exists()).toBe(false);

    // Restore b.ts, then pre-create add target c.ts: entire batch must refuse.
    await writeFile(path.join(checkoutRoot, 'src/b.ts'), 'export const b = 1;\n');
    await writeFile(path.join(checkoutRoot, 'src/c.ts'), 'existing concurrent file\n');
    const addCollision = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
    });
    expect(addCollision.status).toBe('refused');
    expect(addCollision.refusals.map((r) => [r.code, r.path])).toEqual([
      ['target-already-exists', 'src/c.ts'],
    ]);
    expect(await readFile(path.join(checkoutRoot, 'src/a.ts'), 'utf8')).toBe(
      'export const a = 1;\n',
    );

    // Remove conflicting c.ts, then drift staged source: must refuse on sourceSha256.
    await Bun.file(path.join(checkoutRoot, 'src/c.ts')).delete();
    await writeFile(path.join(stagedRoot, 'src/a.ts'), 'export const a = 777;\n');
    const sourceDrift = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
    });
    expect(sourceDrift.status).toBe('refused');
    expect(sourceDrift.refusals.map((r) => [r.code, r.path])).toEqual([
      ['source-hash-mismatch', 'src/a.ts'],
    ]);
    expect(await readFile(path.join(checkoutRoot, 'src/a.ts'), 'utf8')).toBe(
      'export const a = 1;\n',
    );
  });

  test('check mode validates and computes writeOrder without writing any file', async () => {
    const checkoutRoot = await temp('batch-check-checkout-');
    const stagedRoot = await temp('batch-check-staged-');
    await writeBatchTree(checkoutRoot, { 'src/schema.ts': 'export const v = 1;\n' });
    await writeBatchTree(stagedRoot, {
      'src/schema.ts': 'export const v = 2;\n',
      'src/consumer.ts': "import { v } from './schema.ts';\nexport const out = v;\n",
    });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const report = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      check: true,
    });
    expect(report.status).toBe('checked');
    expect(report.mode).toBe('check');
    expect(report.observerStatus).toBe('not-configured');
    expect(report.landed.writeOrder).toEqual(['src/schema.ts', 'src/consumer.ts']);
    expect(report.landed.replaced).toEqual([]);
    expect(report.landed.added).toEqual([]);
    expect(await readFile(path.join(checkoutRoot, 'src/schema.ts'), 'utf8')).toBe(
      'export const v = 1;\n',
    );
    expect(await Bun.file(path.join(checkoutRoot, 'src/consumer.ts')).exists()).toBe(
      false,
    );
  });

  test('preserves POSIX modes, removes files after writes, and reports not-configured without observers', async () => {
    const checkoutRoot = await temp('batch-apply-modes-checkout-');
    const stagedRoot = await temp('batch-apply-modes-staged-');
    const lockDir = await temp('batch-apply-modes-locks-');

    await writeBatchTree(checkoutRoot, {
      'scripts/run.sh': '#!/bin/sh\necho old\n',
      'src/old.ts': 'export const old = 1;\n',
    });
    await chmod(path.join(checkoutRoot, 'scripts/run.sh'), 0o755);

    await writeBatchTree(stagedRoot, {
      'scripts/run.sh': '#!/bin/sh\necho new\n',
      'bin/tool.sh': '#!/bin/sh\necho tool\n',
    });
    await writeFileExactMode(
      path.join(stagedRoot, 'bin/tool.sh'),
      '#!/bin/sh\necho tool\n',
      { mode: 0o755 },
    );

    const { manifest } = await prepareBatchLandManifest({
      checkoutRoot,
      stagedRoot,
      remove: ['src/old.ts'],
    });
    const commitEvents: string[] = [];
    const report = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
      onEvent: (event: BatchLandEvent) => {
        if (event.phase === 'after-commit')
          commitEvents.push(`${event.operation}:${event.path}`);
      },
    });

    expect(report.status).toBe('ok');
    expect(report.observerStatus).toBe('not-configured');
    expect(report.retouchedAfterMiss).toBe(false);
    expect(report.landed.replaced).toEqual(['scripts/run.sh']);
    expect(report.landed.added).toEqual(['bin/tool.sh']);
    expect(report.landed.removed).toEqual(['src/old.ts']);
    // Removals always execute strictly after all writes.
    expect(commitEvents.at(-1)).toBe('remove:src/old.ts');
    expect((await lstat(path.join(checkoutRoot, 'scripts/run.sh'))).mode & 0o777).toBe(
      0o755,
    );
    expect((await lstat(path.join(checkoutRoot, 'bin/tool.sh'))).mode & 0o777).toBe(
      0o755,
    );
    expect(await Bun.file(path.join(checkoutRoot, 'src/old.ts')).exists()).toBe(false);
    expect(report.touched).toHaveLength(2);
    expect(await listBatchTempArtifacts(checkoutRoot)).toEqual([]);
  });

  test('detects pre-commit drift for replace and add after staging and cleans up temp files and empty new directories', async () => {
    const checkoutRoot = await temp('batch-precommit-checkout-');
    const stagedRoot = await temp('batch-precommit-staged-');
    const lockDir = await temp('batch-precommit-locks-');

    await writeBatchTree(checkoutRoot, { 'src/live.ts': 'export const v = 1;\n' });
    await writeBatchTree(stagedRoot, {
      'src/live.ts': 'export const v = 2;\n',
      'new-dir/sub/added.ts': 'export const added = true;\n',
    });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const report = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
      onEvent: async (event) => {
        if (event.phase === 'staged') {
          await writeFile(
            path.join(checkoutRoot, 'src/live.ts'),
            'export const v = 404;\n',
          );
        }
      },
    });

    expect(report.status).toBe('refused');
    expect(report.refusals.map((r) => [r.code, r.path])).toEqual([
      ['target-changed-before-commit', 'src/live.ts'],
    ]);
    expect(await readFile(path.join(checkoutRoot, 'src/live.ts'), 'utf8')).toBe(
      'export const v = 404;\n',
    );
    expect(await Bun.file(path.join(checkoutRoot, 'new-dir/sub/added.ts')).exists()).toBe(
      false,
    );
    expect(await listBatchTempArtifacts(checkoutRoot)).toEqual([]);
    const entries = await readdir(checkoutRoot);
    expect(entries).not.toContain('new-dir');

    /* Also catch an add target appearing between preflight and commit before replacing any file. */
    await writeFile(path.join(checkoutRoot, 'src/live.ts'), 'export const v = 1;\n');
    const addAppearReport = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
      onEvent: async (event) => {
        if (event.phase === 'staged') {
          await writeFile(
            path.join(checkoutRoot, 'new-dir/sub/added.ts'),
            'pre-commit race\n',
          );
        }
      },
    });
    expect(addAppearReport.status).toBe('refused');
    expect(addAppearReport.refusals.map((r) => [r.code, r.path])).toEqual([
      ['target-already-exists', 'new-dir/sub/added.ts'],
    ]);
    expect(await readFile(path.join(checkoutRoot, 'src/live.ts'), 'utf8')).toBe(
      'export const v = 1;\n',
    );
    expect(await listBatchTempArtifacts(checkoutRoot)).toEqual([]);
  });

  test('refuses concurrent add creation via kernel EEXIST without overwriting and reports remaining work', async () => {
    const checkoutRoot = await temp('batch-eexist-checkout-');
    const stagedRoot = await temp('batch-eexist-staged-');
    const lockDir = await temp('batch-eexist-locks-');

    await writeBatchTree(checkoutRoot, { 'src/base.ts': 'export const base = 1;\n' });
    await writeBatchTree(stagedRoot, {
      'src/base.ts': 'export const base = 2;\n',
      'src/raced.ts': "import { base } from './base.ts';\nexport const raced = base;\n",
    });

    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const report = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      lock: { lockDir },
      onEvent: async (event) => {
        if (event.phase === 'before-commit' && event.path === 'src/raced.ts') {
          await writeFile(
            path.join(checkoutRoot, 'src/raced.ts'),
            'concurrently created content\n',
          );
        }
      },
    });

    expect(report.status).toBe('failed');
    expect(report.refusals.map((r) => [r.code, r.path])).toEqual([
      ['target-already-exists', 'src/raced.ts'],
    ]);
    expect(report.landed.replaced).toEqual(['src/base.ts']);
    expect(report.landed.added).toEqual([]);
    expect(report.landed.remaining).toEqual({
      replace: [],
      add: ['src/raced.ts'],
      remove: [],
    });
    expect(await readFile(path.join(checkoutRoot, 'src/raced.ts'), 'utf8')).toBe(
      'concurrently created content\n',
    );
    expect(await listBatchTempArtifacts(checkoutRoot)).toEqual([]);
  });

  test('refuses symlinks, non-regular targets, parent-not-directory and invalid options during preflight', async () => {
    const root = await temp('batch-preflight-edge-');
    const checkoutRoot = path.join(root, 'checkout');
    const stagedRoot = path.join(root, 'staged');
    const lockDir = path.join(root, 'locks');
    await mkdir(checkoutRoot, { recursive: true });
    await mkdir(stagedRoot, { recursive: true });

    await writeBatchTree(checkoutRoot, {
      'file-as-dir': 'plain file\n',
      'dir-as-file/inside.txt': 'x\n',
    });
    await symlink(
      path.join(checkoutRoot, 'file-as-dir'),
      path.join(checkoutRoot, 'live-link.ts'),
    );
    await writeBatchTree(stagedRoot, {
      'live-link.ts': 'new\n',
      'file-as-dir/child.ts': 'new\n',
      'dir-as-file': 'new\n',
    });

    const manualManifest: BatchLandManifest = {
      schema: 'batch-land-manifest/v1',
      replace: [{ path: 'live-link.ts', expectedSha256: sha256Hex('plain file\n') }],
      add: [{ path: 'file-as-dir/child.ts' }, { path: 'dir-as-file' }],
      remove: [{ path: 'missing.ts', expectedSha256: sha256Hex('x') }],
    };

    const report = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest: manualManifest,
      lock: { lockDir },
    });
    expect(report.status).toBe('refused');
    const codes = new Set(report.refusals.map((r) => r.code));
    expect(codes.has('symlink-refused')).toBe(true);
    expect(codes.has('parent-not-directory')).toBe(true);
    expect(codes.has('non-regular-file')).toBe(true);
    expect(codes.has('target-missing')).toBe(true);

    const badOptions = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest: {
        schema: 'batch-land-manifest/v1',
        replace: [],
        add: [],
        remove: [],
      },
      lock: { lockDir },
      retouchDelayMs: -1,
      maxRetouchAttempts: -2,
    });
    expect(badOptions.status).toBe('refused');
    expect(badOptions.refusals.every((r) => r.code === 'invalid-manifest')).toBe(true);

    const overlap = await landPreparedBatch({
      checkoutRoot,
      stagedRoot: checkoutRoot,
      manifest: {
        schema: 'batch-land-manifest/v1',
        replace: [],
        add: [],
        remove: [],
      },
      lock: { lockDir },
    });
    expect(overlap.status).toBe('refused');
    expect(overlap.refusals[0]?.code).toBe('overlapping-roots');

    // Missing roots, invalid observers, missing staged source, symlink staged source, missing replace target, drifted/symlink remove targets.
    const missingRoots = await landPreparedBatch({
      checkoutRoot: absentPath(root, 'absent-checkout'),
      stagedRoot: absentPath(root, 'absent-staged'),
      manifest: { schema: 'batch-land-manifest/v1', replace: [], add: [], remove: [] },
      lock: { lockDir },
    });
    expect(missingRoots.status).toBe('refused');
    expect(missingRoots.refusals.map((r) => r.code)).toEqual([
      'root-unavailable',
      'root-unavailable',
    ]);

    const badExtraObs = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest: { schema: 'batch-land-manifest/v1', replace: [], add: [], remove: [] },
      lock: { lockDir },
      observers: [{ kind: 'http', url: 'ftp://127.0.0.1/invalid' }],
    });
    expect(badExtraObs.status).toBe('refused');
    expect(badExtraObs.refusals[0]?.code).toBe('invalid-manifest');

    await writeBatchTree(checkoutRoot, { 'src/rm-drift.ts': 'live-bytes\n' });
    await symlink(
      path.join(stagedRoot, 'live-link.ts'),
      path.join(stagedRoot, 'staged-link.ts'),
    );
    const morePreflight = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      lock: { lockDir },
      manifest: {
        schema: 'batch-land-manifest/v1',
        replace: [{ path: 'missing-live.ts', expectedSha256: sha256Hex('x') }],
        add: [{ path: 'missing-staged.ts' }, { path: 'staged-link.ts' }],
        remove: [
          { path: 'src/rm-drift.ts', expectedSha256: sha256Hex('stale-bytes\n') },
          { path: 'live-link.ts', expectedSha256: sha256Hex('plain file\n') },
        ],
      },
    });
    expect(morePreflight.status).toBe('refused');
    const moreCodes = new Set(morePreflight.refusals.map((r) => r.code));
    expect(moreCodes.has('target-missing')).toBe(true);
    expect(moreCodes.has('source-missing')).toBe(true);
    expect(moreCodes.has('symlink-refused')).toBe(true);
    expect(moreCodes.has('target-hash-mismatch')).toBe(true);

    // Mid-commit remove failure reports honest remaining work; onEvent throw during staged cleans up temps.
    const removeFailCheckout = await temp('batch-rm-fail-checkout-');
    const removeFailStaged = await temp('batch-rm-fail-staged-');
    await writeBatchTree(removeFailCheckout, { 'src/delete-me.ts': 'gone\n' });
    const removePrep = await prepareBatchLandManifest({
      checkoutRoot: removeFailCheckout,
      stagedRoot: removeFailStaged,
      remove: ['src/delete-me.ts'],
    });
    const removeFail = await landPreparedBatch({
      checkoutRoot: removeFailCheckout,
      stagedRoot: removeFailStaged,
      manifest: removePrep.manifest,
      lock: { lockDir },
      onEvent: async (event) => {
        if (event.phase === 'before-commit' && event.operation === 'remove') {
          await Bun.file(path.join(removeFailCheckout, 'src/delete-me.ts')).delete();
        }
      },
    });
    expect(removeFail.status).toBe('failed');
    expect(removeFail.refusals[0]?.code).toBe('commit-failed');
    expect(removeFail.landed.remaining?.remove).toEqual(['src/delete-me.ts']);

    await writeBatchTree(removeFailStaged, {
      'fresh-sub/item.ts': 'export const item = 1;\n',
    });
    const throwPrep = await prepareBatchLandManifest({
      checkoutRoot: removeFailCheckout,
      stagedRoot: removeFailStaged,
    });
    await expect(
      landPreparedBatch({
        checkoutRoot: removeFailCheckout,
        stagedRoot: removeFailStaged,
        manifest: throwPrep.manifest,
        lock: { lockDir },
        onEvent: (event) => {
          if (event.phase === 'staged') throw new Error('observer hook aborted');
        },
      }),
    ).rejects.toThrow('observer hook aborted');
    expect(await listBatchTempArtifacts(removeFailCheckout)).toEqual([]);
  });
});
