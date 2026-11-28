import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineReleaseProject } from '../src/contract/project.ts';
import { restorePrepareCache } from '../src/engine/prepare-cache.ts';
import { savePrepareCache } from '../src/engine/prepare-cache-save.ts';
import { createReleaseFixture } from './project-fixture.ts';

describe('digest-bound prepare cache', () => {
  test('restores an exact verified boundary and rejects tampering', async () => {
    const fixture = await createReleaseFixture();
    const releaseRoot = path.join(fixture.root, 'prepare-source');
    const stateRoot = path.join(fixture.root, 'prepare-state');
    await mkdir(path.join(releaseRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v1');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"fixture"}\n');
    await writeFile(path.join(releaseRoot, 'node_modules/pkg/index.js'), 'cached');
    const project = defineReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 0,
      },
    });
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    expect(cold.hit).toBeFalse();
    await Promise.all([
      savePrepareCache({
        project,
        releaseRoot,
        stateRoot,
        key: cold.key,
        coldPreparationDurationMs: 10_000,
      }),
      savePrepareCache({
        project,
        releaseRoot,
        stateRoot,
        key: cold.key,
        coldPreparationDurationMs: 10_000,
      }),
    ]);
    await rm(path.join(releaseRoot, 'node_modules'), { recursive: true });
    expect(
      (await restorePrepareCache({ project, releaseRoot, stateRoot })).hit,
    ).toBeTrue();

    const narrowedProject = defineReleaseProject({
      ...project,
      commands: {
        ...project.commands,
        install: { ...project.commands.install, buildResourceLimits: { memoryMb: 256 } },
      },
    });
    const narrowed = await restorePrepareCache({
      project: narrowedProject,
      releaseRoot,
      stateRoot,
    });
    expect(narrowed.hit).toBeFalse();
    expect(narrowed.key).not.toBe(cold.key);

    const changedBoundary = defineReleaseProject({
      ...project,
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['generated'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 0,
      },
    });
    const changedBoundaryResult = await restorePrepareCache({
      project: changedBoundary,
      releaseRoot,
      stateRoot,
    });
    expect(changedBoundaryResult.hit).toBeFalse();
    expect(changedBoundaryResult.key).not.toBe(cold.key);

    const entries = await readdir(path.join(stateRoot, 'prepare-cache'));
    const cacheKey = entries.find((entry) => /^[a-f0-9]{64}$/.test(entry));
    if (!cacheKey) throw new Error('Prepare cache key is missing');
    await writeFile(
      path.join(stateRoot, 'prepare-cache', cacheKey, 'node_modules/pkg/index.js'),
      'tampered',
    );
    await rm(path.join(releaseRoot, 'node_modules'), { recursive: true });
    await expect(
      restorePrepareCache({ project, releaseRoot, stateRoot }),
    ).rejects.toThrow('integrity mismatch');

    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v2');
    expect(
      (await restorePrepareCache({ project, releaseRoot, stateRoot })).hit,
    ).toBeFalse();
  });

  test('skips publication below the declared cold threshold', async () => {
    const fixture = await createReleaseFixture();
    const releaseRoot = path.join(fixture.root, 'prepare-source');
    const stateRoot = path.join(fixture.root, 'prepare-state');
    await mkdir(path.join(releaseRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v1');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"fixture"}\n');
    await writeFile(path.join(releaseRoot, 'node_modules/pkg/index.js'), 'cached');
    const project = defineReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 5_000,
      },
    });
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 2_000,
    });
    expect(existsSync(stateRoot)).toBeFalse();
  });

  test('disables an expensive restore before later integrity work', async () => {
    const fixture = await createReleaseFixture();
    const releaseRoot = path.join(fixture.root, 'prepare-source');
    const stateRoot = path.join(fixture.root, 'prepare-state');
    await mkdir(path.join(releaseRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v1');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"fixture"}\n');
    await writeFile(path.join(releaseRoot, 'node_modules/pkg/index.js'), 'cached');
    const project = defineReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 0,
      },
    });
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 10_000,
    });
    const manifestPath = path.join(
      stateRoot,
      'prepare-cache',
      cold.key,
      '.prepare-cache-manifest.json',
    );
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await writeFile(
      manifestPath,
      `${JSON.stringify({ ...manifest, coldPreparationDurationMs: 0 }, null, 2)}\n`,
    );
    await rm(path.join(releaseRoot, 'node_modules'), { recursive: true });
    expect(
      (await restorePrepareCache({ project, releaseRoot, stateRoot })).hit,
    ).toBeFalse();
    expect(existsSync(path.join(releaseRoot, 'node_modules'))).toBeFalse();
    await writeFile(
      path.join(stateRoot, 'prepare-cache', cold.key, 'node_modules/pkg/index.js'),
      'tampered-after-disable',
    );
    expect(
      (await restorePrepareCache({ project, releaseRoot, stateRoot })).hit,
    ).toBeFalse();
  });

  test('names the install command when a declared cache path was never produced', async () => {
    const fixture = await createReleaseFixture();
    const releaseRoot = path.join(fixture.root, 'unproduced-source');
    const stateRoot = path.join(fixture.root, 'unproduced-state');
    await mkdir(releaseRoot, { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v1');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"fixture"}\n');
    const project = defineReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      commands: {
        ...fixture.project.commands,
        install: { executable: 'bun', args: ['install'], cwd: '.' },
      },
      prepareCache: {
        id: 'dependencies',
        /* A boundary with its own lockfile: a root install never fills it. */
        candidatePaths: ['scripts/release/node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 0,
      },
    });
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });

    await expect(
      savePrepareCache({
        project,
        releaseRoot,
        stateRoot,
        key: cold.key,
        coldPreparationDurationMs: 10_000,
      }),
    ).rejects.toThrow(
      'Prepare cache output is missing: scripts/release/node_modules was not produced by `bun install` in .',
    );

    /*
     * The same declaration must fail below the publication threshold too. It
     * used to pass there: validation sat behind the threshold check, so a
     * preparation that happened to finish in 4852ms hid a misconfigured path
     * that a slower run on the same commit exposed.
     */
    await expect(
      savePrepareCache({
        project,
        releaseRoot,
        stateRoot,
        key: cold.key,
        coldPreparationDurationMs: 1,
      }),
    ).rejects.toThrow('Prepare cache output is missing: scripts/release/node_modules');
  });

  test('still skips publication below the threshold when the declaration holds', async () => {
    const fixture = await createReleaseFixture();
    const releaseRoot = path.join(fixture.root, 'threshold-source');
    const stateRoot = path.join(fixture.root, 'threshold-state');
    await mkdir(path.join(releaseRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v1');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"fixture"}\n');
    await writeFile(path.join(releaseRoot, 'node_modules/pkg/index.js'), 'cached');
    const project = defineReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 5_000,
      },
    });
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });

    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 4_852,
    });

    expect(existsSync(path.join(stateRoot, 'prepare-cache', cold.key))).toBeFalse();
  });

  test('uses prior measured cost to skip a value-negative cache before copying', async () => {
    const fixture = await createReleaseFixture();
    const releaseRoot = path.join(fixture.root, 'known-cost-source');
    const stateRoot = path.join(fixture.root, 'known-cost-state');
    await mkdir(path.join(releaseRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v1');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"fixture"}\n');
    await writeFile(path.join(releaseRoot, 'node_modules/pkg/index.js'), 'cached');
    const project = defineReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 0,
      },
    });
    const first = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: first.key,
      coldPreparationDurationMs: 10_000,
    });
    const firstManifest = path.join(
      stateRoot,
      'prepare-cache',
      first.key,
      '.prepare-cache-manifest.json',
    );
    const manifest = JSON.parse(await readFile(firstManifest, 'utf8'));
    await writeFile(
      firstManifest,
      `${JSON.stringify({ ...manifest, publicationDurationMs: 20_000 }, null, 2)}\n`,
    );

    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v2');
    const second = await restorePrepareCache({ project, releaseRoot, stateRoot });
    const outcome = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: second.key,
      coldPreparationDurationMs: 10_000,
      priorEvidence: second.evidence,
    });

    expect(outcome?.decision).toBe('skipped-known-negative');
    expect(outcome?.knownCacheCostMs).toBe(20_000);
    expect(existsSync(path.join(stateRoot, 'prepare-cache', second.key))).toBeFalse();
  });

  test('bounds first publication by the measured cold preparation cost', async () => {
    const fixture = await createReleaseFixture();
    const releaseRoot = path.join(fixture.root, 'bounded-source');
    const stateRoot = path.join(fixture.root, 'bounded-state');
    await mkdir(path.join(releaseRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v1');
    await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"fixture"}\n');
    await writeFile(path.join(releaseRoot, 'node_modules/pkg/index.js'), 'cached');
    const project = defineReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 0,
      },
    });
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    const outcome = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
      priorEvidence: cold.evidence,
    });

    expect(outcome?.decision).toBe('skipped-budget-exceeded');
    expect(existsSync(path.join(stateRoot, 'prepare-cache', cold.key))).toBeFalse();
  });
});
