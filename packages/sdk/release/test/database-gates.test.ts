import { describe, expect, test } from 'bun:test';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  partitionReleaseGates,
  resolveReleaseGateBatches,
} from '../src/contract/commands.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { candidateGateStateRoot } from '../src/engine/release-binding.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { runReleaseGateBatches } from '../src/plan/gate-execution.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, type ReleaseFixture } from './project-fixture.ts';

/**
 * Gates were one undifferentiated set, and every one of them ran in `prepare` —
 * which is before `migrate`. A test that queries the product database therefore
 * failed *ahead of* the stage that would have made it pass, and the release
 * could never reach that stage.
 *
 * On a database that is deliberately empty — a first deployment, a planned
 * recreation — that is a closed loop: applying the schema needs a release, and
 * the release needs the schema. Observed live as `Release gate wave 6 failed`
 * with ten data-dependent tests inside; after the schema was applied by hand,
 * the same SHA passed without a line of code changing.
 *
 * The fix is not to skip such a gate. Evidence with a quietly dropped gate is
 * the same defect as evidence claiming a run that never happened. They move.
 */
describe('a gate that reads the database runs once there is one', () => {
  /**
   * The order under test, recorded by the gates themselves.
   *
   * Each gate appends its name to a file, and the migration appends its own, so
   * the assertion is about what actually happened in what order rather than
   * about which function was called.
   */
  function projectWithDatabaseGate(fixture: ReleaseFixture, journal: string) {
    const append = (name: string) => ({
      executable: 'bun',
      args: [
        '-e',
        `await Bun.write(${JSON.stringify(journal)}, (await Bun.file(${JSON.stringify(journal)}).text().catch(() => '')) + ${JSON.stringify(`${name}\n`)})`,
      ],
    });
    return boundReleaseProject({
      ...fixture.project,
      componentCommands: {
        gates: {
          'artifact-gate': {
            ...append('artifact-gate'),
            phase: 'validate',
            dependsOn: [],
          },
          'data-gate': {
            ...append('data-gate'),
            phase: 'validate',
            dependsOn: ['artifact-gate'],
            /* The declaration that moves it: this verdict needs a database. */
            reads: ['database'],
          },
        },
        builds: { 'fixture-build': { executable: 'bun', args: ['scripts/build.ts'] } },
      },
    });
  }

  const plan = ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'full',
    reason: 'database gate fixture',
    changedPaths: ['package.json'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: ['fixture'],
    gates: ['artifact-gate', 'data-gate'],
    builds: ['fixture-build'],
    outputs: ['build-output'],
    reusedOutputs: [],
    processes: ['fixture-api'],
    processOutputs: { 'fixture-api': ['build-output'] },
    probes: [],
    databaseImpact: false,
  });

  test('the split is by declaration, and an undeclared gate stays an artifact gate', async () => {
    const fixture = await createReleaseFixture();
    const project = projectWithDatabaseGate(fixture, path.join(fixture.root, 'journal'));

    expect(partitionReleaseGates(project, plan)).toEqual({
      artifact: ['artifact-gate'],
      database: ['data-gate'],
    });
    /* A project that declares nothing has no database gates, as it always meant. */
    expect(partitionReleaseGates(fixture.project, null)).toEqual({
      artifact: [],
      database: [],
    });
  }, 120_000);

  test('the data gate runs after the migration, and the release completes', async () => {
    const fixture = await createReleaseFixture();
    const journal = path.join(fixture.root, 'journal');

    await runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'bootstrap',
        project: projectWithDatabaseGate(fixture, journal),
        plan,
      }),
    );

    const order = (await readFile(journal, 'utf8')).trim().split('\n');
    /* Both ran — nothing was skipped — and the data gate ran second. */
    expect(order).toContain('artifact-gate');
    expect(order).toContain('data-gate');
    expect(order.indexOf('artifact-gate')).toBeLessThan(order.indexOf('data-gate'));
  }, 180_000);

  /*
   * The gates of a candidate keep their state under a root of the candidate's own. The data gate
   * runs after the release has bound its state, so a write it makes relative to the tree goes
   * through the bound link too: that link leads to the gates' root while it runs and back after.
   */
  test("both gates get the candidate's state root, and the data gate's relative write stays out of the deployment's state", async () => {
    const fixture = await createReleaseFixture();
    const seen = path.join(fixture.root, 'seen');
    const record = (name: string, extra = '') => ({
      executable: 'bun',
      args: [
        '-e',
        `require('node:fs').appendFileSync(${JSON.stringify(seen)}, ${JSON.stringify(`${name} `)} + process.env.DEVKIT_RELEASE_STATE_ROOT + '\\n');${extra}`,
      ],
    });
    const project = boundReleaseProject({
      ...fixture.project,
      componentCommands: {
        gates: {
          'artifact-gate': {
            ...record('artifact-gate'),
            phase: 'validate',
            dependsOn: [],
          },
          'data-gate': {
            ...record(
              'data-gate',
              " require('node:fs').writeFileSync('data/from-gate', 'gate');",
            ),
            phase: 'validate',
            dependsOn: ['artifact-gate'],
            reads: ['database'],
          },
        },
        builds: { 'fixture-build': { executable: 'bun', args: ['scripts/build.ts'] } },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'bootstrap',
      project,
      plan,
    });
    await runRelease(options);

    const layout = createReleaseLayout(options);
    const gateRoot = candidateGateStateRoot(options);
    expect((await readFile(seen, 'utf8')).trim().split('\n').sort()).toEqual([
      `artifact-gate ${gateRoot}`,
      `data-gate ${gateRoot}`,
    ]);
    expect(await readFile(path.join(gateRoot, 'data', 'from-gate'), 'utf8')).toBe('gate');
    expect(
      await Bun.file(path.join(layout.stateRoot, 'data', 'from-gate')).exists(),
    ).toBe(false);
    /* The candidate's own link leads back to the deployment's state. */
    expect(await realpath(path.join(layout.releaseRoot, 'data'))).toBe(
      await realpath(path.join(layout.stateRoot, 'data')),
    );
  }, 180_000);

  test('cross-phase prerequisites are resolved once and require successful evidence', async () => {
    const fixture = await createReleaseFixture();
    const journal = path.join(fixture.root, 'journal');
    const project = projectWithDatabaseGate(fixture, journal);
    const dataGate = project.componentCommands?.gates['data-gate'];
    if (!dataGate) throw new Error('fixture requires data gate');
    expect(
      resolveReleaseGateBatches(project, plan, 'database')
        .flat()
        .map((step) => step.command.args),
    ).toEqual([dataGate.args]);
    await expect(
      runReleaseGateBatches({
        project,
        plan,
        projectRoot: fixture.publisherRoot,
        reading: 'database',
      }),
    ).rejects.toThrow('requires completed prerequisite artifact-gate');
    expect(await Bun.file(journal).exists()).toBeFalse();
  });

  for (const fail of [false, true]) {
    test(`migration → database gate → build preserves evidence (gate failure=${fail})`, async () => {
      const fixture = await createReleaseFixture();
      const journal = path.join(fixture.root, 'journal');
      const schema = path.join(fixture.root, 'schema');
      const base = projectWithDatabaseGate(fixture, journal);
      const dataGate = base.componentCommands?.gates['data-gate'];
      if (!base.componentCommands || !dataGate || !base.database)
        throw new Error('fixture contract');
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        plan: { ...plan, databaseImpact: true },
        project: boundReleaseProject({
          ...base,
          database: {
            ...base.database,
            ordering: 'migrate-before-build',
            adapter: {
              ...base.database.adapter,
              inspect: async () =>
                (await Bun.file(schema).exists())
                  ? { ready: true, pending: [], details: 'migrated' }
                  : { ready: false, pending: ['001_add_column'], details: 'pending' },
            },
            migrate: {
              executable: 'bun',
              args: ['-e', `await Bun.write(${JSON.stringify(schema)}, 'migrated')`],
            },
          },
          componentCommands: {
            ...base.componentCommands,
            gates: {
              ...base.componentCommands.gates,
              'data-gate': {
                ...dataGate,
                args: [
                  '-e',
                  `if (!(await Bun.file(${JSON.stringify(schema)}).exists())) throw new Error('schema pending'); ${fail ? "throw new Error('database gate refused');" : dataGate.args[1]}`,
                ],
              },
            },
          },
        }),
      });
      if (fail) await expect(runRelease(options)).rejects.toThrow();
      else await runRelease(options);
      const layout = createReleaseLayout(options);
      const attempt = ReleaseAttemptSchema.parse(
        await Bun.file(layout.attemptReportPath).json(),
      );
      const stages = attempt.stages.map((entry) => entry.id);
      expect(stages.indexOf('migrate')).toBeLessThan(stages.indexOf('database-gates'));
      if (fail) {
        expect(stages).not.toContain('build');
        expect(stages).not.toContain('activate');
        expect(await getActiveReleaseSha(layout)).toBeNull();
      } else {
        expect(stages.indexOf('database-gates')).toBeLessThan(stages.indexOf('build'));
        expect(stages.filter((id) => id === 'database-gates')).toHaveLength(1);
        expect((await readReleaseMetadata(layout)).gateEvidence).toMatchObject({
          databaseGates: ['data-gate'],
        });
        expect((await readFile(journal, 'utf8')).trim().split('\n')).toEqual([
          'artifact-gate',
          'data-gate',
        ]);
      }
    }, 180_000);
  }

  test('a failed artifact prerequisite cannot reach database gates or activation', async () => {
    const fixture = await createReleaseFixture();
    const journal = path.join(fixture.root, 'journal');
    const base = projectWithDatabaseGate(fixture, journal);
    if (!base.componentCommands) throw new Error('fixture contract');
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      plan,
      project: boundReleaseProject({
        ...base,
        componentCommands: {
          ...base.componentCommands,
          gates: {
            ...base.componentCommands.gates,
            'artifact-gate': {
              executable: 'bun',
              args: ['-e', 'process.exit(9)'],
              phase: 'validate',
              dependsOn: [],
            },
          },
        },
      }),
    });
    await expect(runRelease(options)).rejects.toThrow('Release gate wave 1 failed');
    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      await Bun.file(layout.attemptReportPath).json(),
    );
    expect(attempt.stages.map((stage) => stage.id)).not.toContain('database-gates');
    expect(attempt.stages.map((stage) => stage.id)).not.toContain('activate');
    expect(await Bun.file(journal).exists()).toBeFalse();
  });

  test('the record names both sets, so a moved gate is not a lost one', async () => {
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'bootstrap',
      project: projectWithDatabaseGate(fixture, path.join(fixture.root, 'journal')),
      plan,
    });

    await runRelease(options);

    const evidence = (await readReleaseMetadata(createReleaseLayout(options)))
      .gateEvidence;
    if (evidence.mode !== 'executed') throw new Error('unreachable');
    expect(evidence.gates).toEqual(['artifact-gate']);
    expect(evidence.databaseGates).toEqual(['data-gate']);
  }, 180_000);

  test('a failing data gate fails the release rather than being passed over', async () => {
    const fixture = await createReleaseFixture();
    const base = projectWithDatabaseGate(fixture, path.join(fixture.root, 'journal'));
    const gates = base.componentCommands?.gates;
    if (!gates?.['data-gate']) throw new Error('fixture declares a data gate');

    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...fixture.options,
          command: 'bootstrap',
          project: boundReleaseProject({
            ...base,
            componentCommands: {
              gates: {
                ...gates,
                'data-gate': {
                  ...gates['data-gate'],
                  executable: 'bun',
                  args: ['-e', 'process.exit(9)'],
                },
              },
              builds: {
                'fixture-build': { executable: 'bun', args: ['scripts/build.ts'] },
              },
            },
          }),
          plan,
        }),
      ),
    ).rejects.toThrow();
  }, 180_000);
});
