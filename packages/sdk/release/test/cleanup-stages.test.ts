import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseGcRemovalError } from '../src/engine/gc-control.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { neverServed } from '../src/engine/stages/cleanup/pins.ts';
import { assertInsideReleasesRoot } from '../src/engine/stages/cleanup/process-pins.ts';
import {
  drainQuarantine,
  quarantineTarget,
  readLeftoverQuarantine,
  restoreQuarantined,
} from '../src/engine/stages/cleanup/quarantine.ts';
import {
  type CleanupRun,
  measure,
  measureInventoryClass,
  openCleanupRun,
} from '../src/engine/stages/cleanup/run.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
let run: () => CleanupRun;
let layout: ReturnType<typeof createReleaseLayout>;

beforeAll(async () => {
  const fixture = await createReleaseFixture({ retainedReleases: 2 });
  const options = ReleaseOptionsSchema.parse(fixture.options);
  layout = createReleaseLayout(options);
  run = () =>
    openCleanupRun({
      options,
      nodeGenerationCeiling: null,
      persistence: undefined,
      abandonedSha: undefined,
      deferredDeletes: [],
    });
}, 60_000);

const SHA = 'a'.repeat(40);

describe('retention evidence may only pin a direct child of the releases root', () => {
  test('a release root named by its own SHA is accepted as binding and as snapshot', () => {
    const root = path.join(layout.releasesRoot, SHA);
    expect(() => assertInsideReleasesRoot(layout, 'binding', root, SHA)).not.toThrow();
    expect(() => assertInsideReleasesRoot(layout, 'snapshot', root, SHA)).not.toThrow();
  });

  const escapes: [string, string, string][] = [
    ['a sibling of the releases root', path.join('/elsewhere', SHA), SHA],
    ['a nested directory', path.join('releases-root-placeholder', 'inner', SHA), SHA],
    ['another SHA', path.join('releases-root-placeholder', 'b'.repeat(40)), SHA],
    ['the releases root itself', 'releases-root-placeholder', SHA],
  ];
  for (const [name, root, sha] of escapes)
    test(`refuses ${name}, naming the kind of evidence and the path`, () => {
      const releaseRoot = root.replace('releases-root-placeholder', layout.releasesRoot);
      expect(() => assertInsideReleasesRoot(layout, 'binding', releaseRoot, sha)).toThrow(
        `Process binding escapes releases root: ${releaseRoot}`,
      );
      expect(() =>
        assertInsideReleasesRoot(layout, 'snapshot', releaseRoot, sha),
      ).toThrow(`Process snapshot escapes releases root: ${releaseRoot}`);
    });
});

describe('a release is never served only when no activation evidence exists at all', () => {
  const unserved = {
    activatedAt: null,
    processActivation: null,
    processActivationIntent: null,
  };
  test('metadata that cannot be read is not an answer', () => {
    expect(neverServed(null)).toBe(false);
    expect(neverServed(undefined)).toBe(false);
  });

  test('no activation time, no activation and no intent is never served', () => {
    expect(neverServed(unserved)).toBe(true);
  });

  test('an activation time alone means it was served', () => {
    expect(neverServed({ ...unserved, activatedAt: '2026-10-01T00:00:00.000Z' })).toBe(
      false,
    );
  });
});

describe('every measured operation is recorded, in the order it ran', () => {
  test('a throwing operation still records its duration', async () => {
    const current = run();
    await measure(current, 'inventory', async () => 1);
    await expect(
      measure(current, 'release-removal', async () => {
        throw new Error('removal failed');
      }),
    ).rejects.toThrow('removal failed');
    expect(current.operations.map((operation) => operation.id)).toEqual([
      'inventory',
      'release-removal',
    ]);
  });

  test('inventory classes add up, and one unmeasured byte count makes the class unmeasured', async () => {
    const current = run();
    const summary = (bytes: number | null) => () => ({
      artifacts: 2,
      bytes,
      measuredArtifacts: 1,
      reusedArtifacts: 1,
    });
    await measureInventoryClass(current, 'evidence', async () => 0, summary(10));
    await measureInventoryClass(current, 'evidence', async () => 0, summary(5));
    expect(current.inventoryClassTotals.get('evidence')).toMatchObject({
      artifacts: 4,
      bytes: 15,
      measuredArtifacts: 2,
      reusedArtifacts: 2,
    });
    await measureInventoryClass(current, 'evidence', async () => 0, summary(null));
    expect(current.inventoryClassTotals.get('evidence')?.bytes).toBeNull();
    await measureInventoryClass(current, 'evidence', async () => 0, summary(7));
    expect(current.inventoryClassTotals.get('evidence')?.bytes).toBeNull();
  });
});

describe('a removed tree is quarantined by one rename and deleted after the lock', () => {
  test('the target leaves its path at once and is queued under the trash root', async () => {
    const current = run();
    const root = await tempRoot('cleanup-quarantine-');
    const target = path.join(root, 'release tree');
    await mkdir(target);
    await writeFile(path.join(target, 'file'), 'bytes');
    const quarantined = await quarantineTarget(current, {
      target,
      artifactId: 'build-cache:a/b c',
      expectedIdentity: 'identity',
    });
    expect(await pathExists(target)).toBe(false);
    expect(path.dirname(quarantined)).toBe(layout.gcTrashRoot);
    expect(path.basename(quarantined)).toMatch(
      /^build-cache_a_b_c\.[0-9a-f-]{36}\.removing$/u,
    );
    expect(current.deferredDeletes).toEqual([
      {
        target: quarantined,
        artifactId: 'build-cache:a/b c',
        expectedIdentity: 'identity',
      },
    ]);
    expect(await pathExists(path.join(quarantined, 'file'))).toBe(true);
  });

  test('the maintenance runner is asked whether to continue before anything moves', async () => {
    const root = await tempRoot('cleanup-quarantine-');
    const target = path.join(root, 'tree');
    await mkdir(target);
    const yielded = new Error('release-gc-yielded');
    const current = {
      ...run(),
      assertContinue: async () => {
        throw yielded;
      },
    };
    await expect(
      quarantineTarget(current, { target, artifactId: 'x', expectedIdentity: 'y' }),
    ).rejects.toBe(yielded);
    expect(await pathExists(target)).toBe(true);
    expect(current.deferredDeletes).toEqual([]);
  });

  test('a quarantined tree is put back and forgotten when the step after the rename failed', async () => {
    const current = run();
    const root = await tempRoot('cleanup-quarantine-');
    const target = path.join(root, 'tree');
    await mkdir(target);
    const quarantined = await quarantineTarget(current, {
      target,
      artifactId: 'restored',
      expectedIdentity: 'y',
    });
    await restoreQuarantined(current, quarantined, target);
    expect(await pathExists(target)).toBe(true);
    expect(await pathExists(quarantined)).toBe(false);
    expect(current.deferredDeletes).toEqual([]);
  });

  test('what an earlier pass left in the trash is found by its name only', async () => {
    const current = run();
    const root = await tempRoot('cleanup-quarantine-');
    const target = path.join(root, 'tree');
    await mkdir(target);
    const quarantined = await quarantineTarget(current, {
      target,
      artifactId: 'left-over',
      expectedIdentity: 'y',
    });
    await writeFile(path.join(layout.gcTrashRoot, 'not-ours.txt'), 'x');
    const leftovers = await readLeftoverQuarantine(layout);
    expect(leftovers.map((entry) => entry.target)).toContain(quarantined);
    expect(leftovers.every((entry) => entry.target.endsWith('.removing'))).toBe(true);
    expect(leftovers.find((entry) => entry.target === quarantined)?.artifactId).toBe(
      'quarantine:left-over',
    );
  });

  test('draining deletes what was queued, and an entry another drainer already took is skipped', async () => {
    const current = run();
    const root = await tempRoot('cleanup-quarantine-');
    const target = path.join(root, 'tree');
    await mkdir(target);
    const quarantined = await quarantineTarget(current, {
      target,
      artifactId: 'drained',
      expectedIdentity: 'expected',
    });
    await drainQuarantine(current.deferredDeletes);
    expect(await pathExists(quarantined)).toBe(false);
    const failure = await drainQuarantine([
      { target: quarantined, artifactId: 'gone', expectedIdentity: 'expected' },
    ]).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeNull();
    /* An entry that cannot be taken (its claimed name exceeds the file-name limit) fails with its evidence. */
    const stuck = path.join(root, `${'s'.repeat(240)}.removing`);
    await mkdir(stuck);
    const refused = await drainQuarantine([
      { target: stuck, artifactId: 'stuck', expectedIdentity: 'expected' },
    ]).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ReleaseGcRemovalError);
    expect(refused).toMatchObject({
      evidence: {
        operation: 'drain-quarantine',
        artifactId: 'stuck',
        expectedIdentity: 'expected',
      },
    });
    expect((await readdir(layout.gcTrashRoot)).includes(path.basename(quarantined))).toBe(
      false,
    );
  });
});
