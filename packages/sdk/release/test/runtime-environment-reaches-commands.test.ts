import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BuildMode } from '../src/build/build-mode.ts';
import type { ReleaseProbe } from '../src/contract/adapters.ts';
import type { ReleaseCommand } from '../src/contract/command-schema.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { readReleasePrivateEnvironment } from '../src/engine/release-binding.ts';
import { migrateRelease } from '../src/engine/stages/migrate.ts';
import { preflightRelease } from '../src/engine/stages/preflight.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { seedInitialRelease } from '../src/engine/stages/seed.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  environmentRecorder,
  readRecordedEnvironment,
} from './fixtures/environment-recorder.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const FILE_DATABASE = 'postgres:///runtime_file_fixture';
const ISSUED_DATABASE = 'postgres:///runtime_issued_fixture';
const PRIVATE_VALUE = 'runtime-private-fixture-value';

const RECORDED = ['DATABASE_URL', 'FIXTURE_RUNTIME_PRIVATE', 'DEVKIT_RELEASE_SHA'];

/** Records what a runtime command received, and for a restore point also writes the snapshot. */
function recorder(file: string, restorePoint = false): ReleaseCommand {
  return environmentRecorder(
    file,
    RECORDED,
    restorePoint
      ? "await Bun.write(process.env.DEVKIT_RESTORE_POINT ?? '', 'snapshot');"
      : '',
  );
}

const scenarios: { mode: BuildMode; issued: boolean }[] = [
  { mode: 'portable-artifact', issued: false },
  { mode: 'portable-artifact', issued: true },
  { mode: 'build-in-place', issued: false },
];

for (const scenario of scenarios) {
  test(`runtime commands receive the private file in ${scenario.mode}, issued=${scenario.issued}, pending=0`, async () => {
    const fixture = await createReleaseFixture();
    await writeFile(
      fixture.environmentFile,
      `DATABASE_URL=${FILE_DATABASE}\nFIXTURE_RUNTIME_PRIVATE=${PRIVATE_VALUE}\nDEVKIT_RELEASE_SHA=from-file\n`,
    );
    const database = fixture.project.database;
    if (!database) throw new Error('the fixture declares a database');
    const logs = {
      migrate: path.join(fixture.root, 'migration-observation'),
      seed: path.join(fixture.root, 'seed-observation'),
      preflight: path.join(fixture.root, 'preflight-observation'),
    };
    const expectedDatabase = scenario.issued ? ISSUED_DATABASE : FILE_DATABASE;
    const inspections: Readonly<Record<string, string>>[] = [];
    /* Every probe phase and every host requirement sees what the commands see. */
    const observedByProbes: Record<string, Readonly<Record<string, string>>> = {};
    const probe = (phase: ReleaseProbe['phase']): ReleaseProbe => ({
      id: `environment-${phase}`,
      phase,
      availability: {
        environmentNames: ['DEVKIT_RELEASE_SHA'],
        requirement: 'required',
        remediation: 'the release binding names the release',
      },
      async verify(context) {
        observedByProbes[phase] = context.environment;
      },
    });
    const project = boundReleaseProject({
      ...fixture.project,
      buildMode: scenario.mode,
      environmentNames: { required: [], database: ['DATABASE_URL'] },
      commands: { ...fixture.project.commands, preflight: recorder(logs.preflight) },
      probes: [probe('pre-activation'), probe('post-activation'), probe('public')],
      hostRequirements: [
        {
          id: 'environment-host-requirement',
          requirement: 'required',
          remediation: 'none',
          async check(context) {
            observedByProbes['host-requirement'] = context.environment;
          },
        },
      ],
      database: {
        ...database,
        adapter: {
          ...database.adapter,
          async inspect(context) {
            inspections.push(context.environment);
            return { ready: true, pending: [], details: 'ready' };
          },
        },
        async inspectSeed(context) {
          inspections.push(context.environment);
          return 'absent';
        },
        migrate: recorder(logs.migrate),
        seed: recorder(logs.seed),
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      processMode: 'supervisor',
      plan: {
        ...fixtureReleasePlan,
        probes: project.probes.map((one) => one.id).sort(),
      },
      ...(scenario.issued
        ? { nodeIssuedDatabase: { DATABASE_URL: ISSUED_DATABASE } }
        : {}),
    });

    if (scenario.issued) {
      // Node-issued values enter after allocation; the full runner owns and recalculates them.
      await prepareRelease(options);
      const privateEnvironment = await readReleasePrivateEnvironment(options);
      await preflightRelease(options, privateEnvironment);
      await migrateRelease(options, privateEnvironment);
      await seedInitialRelease(options, privateEnvironment);
    } else {
      await runRelease(options);
    }

    const layout = createReleaseLayout(options);
    for (const file of Object.values(logs)) {
      expect(await readRecordedEnvironment(file)).toEqual({
        DATABASE_URL: expectedDatabase,
        FIXTURE_RUNTIME_PRIVATE: PRIVATE_VALUE,
        DEVKIT_RELEASE_SHA: fixture.sha,
        environmentFile: scenario.mode === 'build-in-place',
      });
    }
    expect(inspections.length).toBeGreaterThan(0);
    if (!scenario.issued)
      expect(Object.keys(observedByProbes).sort()).toEqual([
        'host-requirement',
        'post-activation',
        'pre-activation',
        'public',
      ]);
    for (const environment of [...inspections, ...Object.values(observedByProbes)]) {
      expect(environment.DATABASE_URL).toBe(expectedDatabase);
      expect(environment.FIXTURE_RUNTIME_PRIVATE).toBe(PRIVATE_VALUE);
      expect(environment.DEVKIT_RELEASE_SHA).toBe(fixture.sha);
    }
    expect(await pathExists(path.join(layout.releaseRoot, '.env'))).toBe(
      scenario.mode === 'build-in-place',
    );
    if (!scenario.issued) {
      const attempt = ReleaseAttemptSchema.parse(
        JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
      );
      expect(attempt.status).toBe('verified');
      expect(attempt.database.pendingDetected).toBeFalse();
      expect(attempt.database.seedExecuted).toBeTrue();
    }
  }, 60_000);
}

test('a portable restore point receives the runtime binding before migration', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(
    fixture.environmentFile,
    `DATABASE_URL=${FILE_DATABASE}\nFIXTURE_RUNTIME_PRIVATE=${PRIVATE_VALUE}\nDEVKIT_RESTORE_POINT=from-file\n`,
  );
  const migrated = path.join(fixture.root, 'migrated');
  const snapshot = path.join(fixture.root, 'restore-observation');
  const database = fixture.project.database;
  if (!database) throw new Error('the fixture declares a database');
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: boundReleaseProject({
      ...fixture.project,
      buildMode: 'portable-artifact',
      environmentNames: { database: ['DATABASE_URL'] },
      restorePoint: recorder(snapshot, true),
      database: {
        ...database,
        adapter: {
          ...database.adapter,
          async inspect() {
            const ready = await pathExists(migrated);
            return { ready, pending: ready ? [] : ['001_initial'], details: 'fixture' };
          },
        },
        migrate: {
          executable: 'bun',
          args: [
            '-e',
            `if (!await Bun.file(${JSON.stringify(snapshot)}).exists()) throw new Error('restore point must precede migration'); await Bun.write(${JSON.stringify(migrated)}, 'migrated');`,
          ],
        },
      },
    }),
    nodeIssuedDatabase: { DATABASE_URL: ISSUED_DATABASE },
  });
  await prepareRelease(options);

  const result = await migrateRelease(
    options,
    await readReleasePrivateEnvironment(options),
  );

  expect(await readRecordedEnvironment(snapshot)).toEqual({
    DATABASE_URL: ISSUED_DATABASE,
    FIXTURE_RUNTIME_PRIVATE: PRIVATE_VALUE,
    DEVKIT_RELEASE_SHA: fixture.sha,
    environmentFile: false,
  });
  expect(result.restorePoint).not.toBeNull();
  if (!result.restorePoint) throw new Error('the pending migration took a restore point');
  expect(await readFile(result.restorePoint, 'utf8')).toBe('snapshot');
  expect(result.migrationsApplied).toBeTrue();
});
