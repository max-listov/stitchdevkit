import { describe, expect, test } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseSeedState } from '../src/contract/database-adapters.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { resolveReleasePlannedStages } from '../src/engine/planned-stages.ts';
import { runRelease } from '../src/engine/release.ts';
import { seedInitialRelease } from '../src/engine/stages/seed.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  createReleaseFixture,
  fixtureReleasePlan,
  type ReleaseFixture,
} from './project-fixture.ts';

/**
 * The seed decision used to be "is there an active release", which answers a
 * different question: *has anything ever been deployed here*. The two agree
 * until the moment they matter — a database recreated under a live release —
 * and there the engine sees a release, concludes the data is present, and
 * activates a candidate whose verification depends on data nobody put there.
 *
 * The operator's only remaining path was to break one operation into three:
 * release, then run the seed command by hand inside a prepared release
 * directory with hand-set environment, then release again. That order is
 * nowhere in the contract and is found by experience.
 */
describe('seeding follows the database, not the presence of a release', () => {
  function projectAnswering(
    fixture: ReleaseFixture,
    answers: ReleaseSeedState[],
    journal: string,
  ) {
    const database = fixture.project.database;
    if (!database) throw new Error('the fixture declares a database');
    return boundReleaseProject({
      ...fixture.project,
      database: {
        ...database,
        seed: {
          executable: 'bun',
          args: [
            '-e',
            `await Bun.write(${JSON.stringify(journal)}, (await Bun.file(${JSON.stringify(journal)}).text().catch(() => '')) + 'seeded\\n')`,
          ],
        },
        async inspectSeed() {
          return answers.shift() ?? 'present';
        },
      },
    });
  }

  test('an empty database under a live release is seeded by the same operation', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    const journal = path.join(fixture.root, 'seed-journal');
    /* First release: nothing deployed, nothing seeded. */
    const first = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project: projectAnswering(fixture, ['absent'], journal),
    });
    await runRelease(first);
    expect((await readFile(journal, 'utf8')).trim().split('\n')).toEqual(['seeded']);

    /*
     * Now the database is recreated under the live release. The old rule saw a
     * release and skipped; the database says the data is gone.
     */
    const layout = createReleaseLayout(first);
    await rm(layout.bootstrapSeedMarkerPath, { force: true });
    expect(
      await seedInitialRelease(
        ReleaseOptionsSchema.parse({
          ...first,
          project: projectAnswering(fixture, ['absent'], journal),
        }),
        {},
      ),
    ).toBe(true);
    expect((await readFile(journal, 'utf8')).trim().split('\n')).toEqual([
      'seeded',
      'seeded',
    ]);
  }, 180_000);

  test('a database that reports its data is present is not seeded again', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    const journal = path.join(fixture.root, 'seed-journal');
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project: projectAnswering(fixture, ['present'], journal),
    });

    expect(await seedInitialRelease(options, {})).toBe(false);
    expect(await readFile(journal, 'utf8').catch(() => null)).toBeNull();
  }, 180_000);

  /* A project that declares nothing keeps the rule it has always had. */
  test('a project that declares no check behaves exactly as before', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });

    expect(
      resolveReleasePlannedStages({
        command: 'auto',
        hasActiveRelease: true,
        mutationBeforeBuild: false,
        contentSelected: false,
      }),
    ).not.toContain('seed');
    /* And with a declared check the stage is routed, so the database can decide. */
    expect(
      resolveReleasePlannedStages({
        command: 'auto',
        hasActiveRelease: true,
        mutationBeforeBuild: false,
        contentSelected: false,
        seedInspectionDeclared: true,
      }),
    ).toContain('seed');
    expect(fixture.sha).toBeDefined();
  }, 120_000);
});

/**
 * "Authorization required" from a probe whose principal the seed creates does
 * not distinguish "the principal does not exist yet" from "the principal
 * refused". The first is the expected state of a first deployment; the second
 * is a real access failure. Reported identically, an operator reads a working
 * deployment as a broken one.
 */
describe('a probe that needs seeded data says which stage owes it', () => {
  test('the failure names the missing stage rather than the product', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'authenticated-surface',
          phase: 'pre-activation',
          requires: 'seeded',
          async verify() {
            throw new Error('Authorization required');
          },
        },
      ],
    });

    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...fixture.options,
          command: 'auto',
          project,
          plan: { ...fixtureReleasePlan, probes: ['authenticated-surface'] },
        }),
      ),
    ).rejects.toThrow(/release-probe-needs-seeded-data: authenticated-surface/);
  }, 180_000);

  test('a probe that does not declare it fails as it always did', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'public-surface',
          phase: 'pre-activation',
          async verify() {
            throw new Error('Authorization required');
          },
        },
      ],
    });

    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...fixture.options,
          command: 'auto',
          project,
          plan: { ...fixtureReleasePlan, probes: ['public-surface'] },
        }),
      ),
    ).rejects.toThrow(/Authorization required/);
  }, 180_000);
});
