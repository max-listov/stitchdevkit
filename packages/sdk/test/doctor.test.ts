import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { canonicalSourceDigest } from '../src/accountability/digests.ts';
import { doctorConsumer } from '../src/doctor.ts';

const tempRoot = temporaryRoots();

describe('consumer doctor', () => {
  test('classifies a tree without a consumer receipt as not adopted', async () => {
    const root = await tempRoot('devkit-doctor-');
    const result = await doctorConsumer({ root });
    expect(result.state).toBe('not-adopted');
    expect(result.ready).toBeFalse();
    expect(result.nextCommand).toContain('adoption checklist');
  });

  test('a receipt that cannot be looked at is unknown, not reported as missing', async () => {
    const root = await tempRoot('devkit-doctor-unreadable-');
    /* A file where the `.devkit` directory belongs: the receipt path fails with ENOTDIR for every user. */
    await writeFile(path.join(root, '.devkit'), 'x');
    const result = await doctorConsumer({ root });
    expect(result.ready).toBeFalse();
    const receipt = result.checks.find((check) => check.id === 'receipt');
    expect(receipt?.detail).toContain('.devkit/dependencies.json cannot be read');
    expect(receipt?.detail).toContain('ENOTDIR');
    expect(receipt?.detail).not.toContain('is missing');
    /* The earlier preview forms could not be looked at either: a blocking check, and the next step names why. */
    const legacy = result.checks.find((check) => check.id === 'legacy-preview-form');
    expect(legacy).toMatchObject({ status: 'failed', blocking: true });
    expect(legacy?.detail).toContain('earlier preview forms cannot be inspected');
    expect(legacy?.detail).toContain('ENOTDIR');
    expect(result.nextCommand).toContain('ENOTDIR');
  });

  test('digests a tracked directory symlink without following its contents', async () => {
    const root = await tempRoot('devkit-source-digest-');
    await mkdir(path.join(root, 'workspace'));
    await writeFile(path.join(root, 'workspace/index.ts'), 'export {};\n');
    await symlink('workspace', path.join(root, 'workspace-link'));
    requireProcessSync(['git', 'init', '-q'], root);
    requireProcessSync(['git', 'add', '.'], root);
    await expect(canonicalSourceDigest({ root, excludedPaths: [] })).resolves.toMatch(
      /^[0-9a-f]{64}$/,
    );
  });
});

describe('a receipt of an earlier layout', () => {
  test('is named with the command that brings it to the current layout, and nothing else is judged', async () => {
    const root = await tempRoot('devkit-doctor-layout-');
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await writeFile(
      path.join(root, '.devkit/dependencies.json'),
      JSON.stringify({ schemaVersion: 5, suiteManifest: 'vendor/x.manifest.json' }),
    );
    const result = await doctorConsumer({ root });
    expect(result.checks).toEqual([
      expect.objectContaining({
        id: 'receipt-layout',
        status: 'failed',
        blocking: true,
        detail: expect.stringContaining('schema 5'),
      }),
    ]);
    expect(result.nextCommand).toBe(`devkit consumer-update ${root}`);
    expect(result.ready).toBeFalse();
  });
});
