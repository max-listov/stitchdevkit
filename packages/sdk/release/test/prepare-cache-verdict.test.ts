import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ReleaseProject } from '../src/contract/project.ts';
import { restorePrepareCache } from '../src/engine/prepare-cache.ts';
import { savePrepareCache } from '../src/engine/prepare-cache-save.ts';
import { PREPARE_CACHE_VERDICT_TTL_MS } from '../src/engine/prepare-cache-verdict.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/**
 * A tree to publish, and a project that would like it cached.
 *
 * `minimumColdPreparationDurationMs: 0` keeps the threshold out of the way, so
 * a zero cold cost is a deadline that has already passed rather than a run too
 * cheap to bother with — the budget refusal reproduces from arithmetic instead
 * of from how fast the machine happens to be today.
 */
async function preparedTree(): Promise<{
  project: ReleaseProject;
  releaseRoot: string;
  stateRoot: string;
}> {
  const fixture = await createReleaseFixture();
  const releaseRoot = path.join(fixture.root, 'prepare-source');
  const stateRoot = path.join(fixture.root, 'prepare-state');
  await mkdir(path.join(releaseRoot, 'node_modules/pkg'), { recursive: true });
  await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v1');
  await writeFile(path.join(releaseRoot, 'package.json'), '{"name":"fixture"}\n');
  await writeFile(path.join(releaseRoot, 'node_modules/pkg/index.js'), 'cached');
  return {
    project: boundReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 0,
      },
    }),
    releaseRoot,
    stateRoot,
  };
}

function verdictFile(stateRoot: string): string {
  return path.join(stateRoot, 'prepare-cache', '.prepare-cache-verdict.json');
}

/** State the manifest's timings instead of racing a machine into producing them. */
async function rewriteManifest(
  stateRoot: string,
  key: string,
  timings: { coldPreparationDurationMs: number; restoreDurationMs?: number },
): Promise<void> {
  const file = path.join(stateRoot, 'prepare-cache', key, '.prepare-cache-manifest.json');
  const current: unknown = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(
    file,
    `${JSON.stringify({ ...z.looseObject({}).parse(current), ...timings })}\n`,
  );
}

describe('a publication refused by its own budget', () => {
  /*
   * The whole defect in one assertion: publication is measured, thrown away and
   * measured again. A production node's cache directory stayed empty from the
   * day it was declared while every release paid the full copy to relearn the
   * same number.
   */
  test('is not attempted a second time for the same key', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    expect(cold.hit).toBeFalse();

    const first = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    expect(first?.decision).toBe('skipped-budget-exceeded');
    expect(first?.operations.map((operation) => operation.id)).toContain('publication');

    const second = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    expect(second?.decision).toBe('skipped-known-negative');
    /* No publication timing means no copy was started, not merely a fast one. */
    expect(second?.operations.map((operation) => operation.id)).not.toContain(
      'publication',
    );
    expect(second?.knownCacheCostMs).toBe(first?.knownCacheCostMs ?? -1);

    /* And nothing was left behind to be swept up later. */
    const entries = await readdir(path.join(stateRoot, 'prepare-cache'));
    expect(entries.filter((entry) => entry.includes('.preparing-'))).toBeEmpty();
  });

  test('records what it measured, and against what', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    const verdict: unknown = JSON.parse(await readFile(verdictFile(stateRoot), 'utf8'));
    expect(verdict).toMatchObject({
      schemaVersion: 1,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    /*
     * A bound, not a cost: the attempt was stopped at its deadline, so the
     * number is about the deadline rather than about the copy. Naming it a cost
     * would invite arithmetic it cannot support — one node reported 53438ms and
     * 36100ms for the same copy because the install it raced had changed.
     */
    expect(verdict).not.toHaveProperty('publicationCostMs');
  });

  /*
   * The verdict is identified by its key and expired by its age, never the
   * other way round: different bytes deserve their own attempt, and the same
   * bytes on faster hardware eventually deserve one too.
   */
  test('is confined to the key it was measured for', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    expect(
      (
        await savePrepareCache({
          project,
          releaseRoot,
          stateRoot,
          key: cold.key,
          coldPreparationDurationMs: 0,
        })
      )?.decision,
    ).toBe('skipped-known-negative');

    await writeFile(path.join(releaseRoot, 'bun.lock'), 'lock-v2');
    const moved = await restorePrepareCache({ project, releaseRoot, stateRoot });
    expect(moved.key).not.toBe(cold.key);
    /* Different bytes, so the attempt is made again rather than inherited. */
    const retried = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: moved.key,
      coldPreparationDurationMs: 0,
    });
    expect(retried?.decision).toBe('skipped-budget-exceeded');
  });

  /*
   * A refusal records what publishing cost, not a decision to stop asking. The
   * same number is a refusal against a cheap install and a bargain against an
   * expensive one, so the comparison is redone every time — otherwise the first
   * measurement would outlive the conditions that produced it.
   */
  test('is re-read against the install it is being compared with', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    const worthItNow = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 600_000,
    });
    expect(worthItNow?.decision).toBe('published');
    /* A publication that finished refutes the refusal that preceded it. */
    expect(existsSync(verdictFile(stateRoot))).toBeFalse();
  });

  test('stops standing once it is older than the machine it measured', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    const recorded: unknown = JSON.parse(await readFile(verdictFile(stateRoot), 'utf8'));
    const stale = {
      ...z.looseObject({}).parse(recorded),
      measuredAt: new Date(
        Date.now() - PREPARE_CACHE_VERDICT_TTL_MS - 60_000,
      ).toISOString(),
    };
    await writeFile(verdictFile(stateRoot), `${JSON.stringify(stale)}\n`);

    /* Expired, so the machine is asked again and answers for itself. */
    const retried = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    expect(retried?.decision).toBe('skipped-budget-exceeded');
    expect(retried?.operations.map((operation) => operation.id)).toContain('publication');
  });

  /*
   * A state root that will not take the write is a node that keeps paying,
   * which is exactly the behaviour that existed before — never a reason to fail
   * a release whose only remaining work was an optimisation for next time.
   */
  test('does not fail the release when it cannot be written', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    /* A directory where the verdict file belongs: rename onto it cannot win. */
    await mkdir(verdictFile(stateRoot), { recursive: true });
    const outcome = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 0,
    });
    expect(outcome?.decision).toBe('skipped-budget-exceeded');
  });

  /*
   * The restore side asks the same question from the other end, off a manifest
   * a successful publication left behind — and neither of its refusals had a
   * test, because both depend on numbers that only a slow enough machine
   * produces by accident. The manifest is data the cache owns, so the numbers
   * are stated rather than raced for.
   */
  test('refuses to restore a cache whose recorded install was too cheap to keep', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 600_000,
    });
    await rewriteManifest(stateRoot, cold.key, { coldPreparationDurationMs: 1_000 });
    await rm(path.join(releaseRoot, 'node_modules'), { recursive: true });

    const demanding = boundReleaseProject({
      ...project,
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 5_000,
      },
    });
    const outcome = await restorePrepareCache({
      project: demanding,
      releaseRoot,
      stateRoot,
    });
    expect(outcome.hit).toBeFalse();
    expect(outcome.evidence?.decision).toBe('skipped-below-threshold');
  });

  test('refuses to restore a cache that costs more than the warm budget allows', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 600_000,
    });
    /* A warm budget of a fifth of 50s is 10s, and restoring is recorded at 30s. */
    await rewriteManifest(stateRoot, cold.key, {
      coldPreparationDurationMs: 50_000,
      restoreDurationMs: 30_000,
    });
    await rm(path.join(releaseRoot, 'node_modules'), { recursive: true });

    const outcome = await restorePrepareCache({ project, releaseRoot, stateRoot });
    expect(outcome.hit).toBeFalse();
    expect(outcome.evidence?.decision).toBe('skipped-known-negative');
    expect(outcome.evidence?.knownCacheCostMs).toBe(30_000);
  });

  test('is ignored rather than fatal when it cannot be read', async () => {
    const { project, releaseRoot, stateRoot } = await preparedTree();
    const cold = await restorePrepareCache({ project, releaseRoot, stateRoot });
    await mkdir(path.join(stateRoot, 'prepare-cache'), { recursive: true });
    await writeFile(verdictFile(stateRoot), '{not json');
    const published = await savePrepareCache({
      project,
      releaseRoot,
      stateRoot,
      key: cold.key,
      coldPreparationDurationMs: 600_000,
    });
    expect(published?.decision).toBe('published');
  });
});
