import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { restoreGateCaches, saveGateCaches } from '../src/engine/gate-cache.ts';
import { pathExists } from '../src/engine/layout.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function cacheFixture() {
  const fixture = await createReleaseFixture();
  const stateRoot = path.join(fixture.root, 'state');
  const project = boundReleaseProject({
    ...fixture.project,
    stateDirectories: [...fixture.project.stateDirectories, 'gate-cache'],
    gateCaches: [
      {
        id: 'db-tsbuildinfo',
        gate: 'db-check',
        candidatePath: 'packages/db/.tsbuildinfo',
        statePath: 'gate-cache/db',
        keyFiles: ['tsconfig.json'],
      },
    ],
  });
  const candidate = async (name: string, tsconfig = '{"strict":true}') => {
    const releaseRoot = path.join(fixture.root, name);
    await mkdir(path.join(releaseRoot, 'packages/db'), { recursive: true });
    await writeFile(path.join(releaseRoot, 'tsconfig.json'), tsconfig);
    return releaseRoot;
  };
  return { project, stateRoot, candidate };
}

describe('gate tool caches', () => {
  test('publishes from a green candidate and restores warm into the next', async () => {
    const { project, stateRoot, candidate } = await cacheFixture();
    const first = await candidate('candidate-a');
    await writeFile(path.join(first, 'packages/db/.tsbuildinfo'), 'incremental-state');

    await saveGateCaches({ project, releaseRoot: first, stateRoot });
    /* An accelerator, not a release artifact: gone from the candidate. */
    expect(await pathExists(path.join(first, 'packages/db/.tsbuildinfo'))).toBeFalse();

    const second = await candidate('candidate-b');
    const outcomes = await restoreGateCaches({
      project,
      releaseRoot: second,
      stateRoot,
      planKind: 'selective',
      plannedGates: ['db-check'],
    });
    expect(outcomes).toEqual([{ id: 'db-tsbuildinfo', hit: true }]);
    expect(await readFile(path.join(second, 'packages/db/.tsbuildinfo'), 'utf8')).toBe(
      'incremental-state',
    );
  });

  test('a full plan, a changed key and a corrupted entry are all cold runs', async () => {
    const { project, stateRoot, candidate } = await cacheFixture();
    const seed = await candidate('candidate-a');
    await writeFile(path.join(seed, 'packages/db/.tsbuildinfo'), 'incremental-state');
    await saveGateCaches({ project, releaseRoot: seed, stateRoot });

    /* Full plan: the from-scratch proof exists by construction. */
    const full = await restoreGateCaches({
      project,
      releaseRoot: await candidate('candidate-full'),
      stateRoot,
      planKind: 'full',
      plannedGates: ['db-check'],
    });
    expect(full).toEqual([{ id: 'db-tsbuildinfo', hit: false, skipped: 'full-plan' }]);

    /* A changed key file is a different world: cold. */
    const rekeyed = await restoreGateCaches({
      project,
      releaseRoot: await candidate('candidate-rekeyed', '{"strict":false}'),
      stateRoot,
      planKind: 'selective',
      plannedGates: ['db-check'],
    });
    expect(rekeyed).toEqual([{ id: 'db-tsbuildinfo', hit: false }]);

    /* A tampered entry fails its digest and is refused, never trusted. */
    const entries = await Array.fromAsync(
      new Bun.Glob('*/packages/db/.tsbuildinfo').scan({
        cwd: path.join(stateRoot, 'gate-cache/db'),
      }),
    );
    expect(entries).toHaveLength(1);
    const stored = path.join(stateRoot, 'gate-cache/db', entries[0] ?? '');
    await writeFile(stored, 'tampered');
    const tampered = await restoreGateCaches({
      project,
      releaseRoot: await candidate('candidate-tampered'),
      stateRoot,
      planKind: 'selective',
      plannedGates: ['db-check'],
    });
    expect(tampered).toEqual([{ id: 'db-tsbuildinfo', hit: false }]);

    /* A gate outside the plan is not even considered. */
    const unplanned = await restoreGateCaches({
      project,
      releaseRoot: await candidate('candidate-unplanned'),
      stateRoot,
      planKind: 'selective',
      plannedGates: ['frontend-check'],
    });
    expect(unplanned).toEqual([]);
  });
});
