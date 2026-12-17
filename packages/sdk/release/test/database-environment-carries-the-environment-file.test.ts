import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RELEASE_SHA_ENV } from '../src/contract/environment.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  databaseInspectionContextFor,
  readReleasePrivateEnvironment,
  releaseEnvironmentFor,
  runtimeEnvironmentFor,
} from '../src/engine/release-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * Runtime commands, maintenance capabilities and database adapters share the file's values
 * with the release binding on top, independently of the candidate environment link.
 */
test('the maintenance window and the database adapter see the project environment file', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(fixture.environmentFile, 'DATABASE_URL=postgres://fixture/db\n', {
    mode: 0o600,
  });
  const privateEnvironment = await readReleasePrivateEnvironment(fixture.options);
  const inspection = databaseInspectionContextFor(fixture.options, privateEnvironment);
  expect(inspection.environment.DATABASE_URL).toBe('postgres://fixture/db');
  expect(inspection.environment[RELEASE_SHA_ENV]).toBe(fixture.options.sha);
  const maintenance = runtimeEnvironmentFor(fixture.options, privateEnvironment);
  expect(maintenance.DATABASE_URL).toBe('postgres://fixture/db');
  expect(maintenance[RELEASE_SHA_ENV]).toBe(fixture.options.sha);
});

test('issued database, port and release identity override private file bindings at a retained root', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(
    fixture.environmentFile,
    'DATABASE_URL=postgres:///file\nFIXTURE_PORT=1\n',
    { mode: 0o600 },
  );
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    nodeIssuedDatabase: { DATABASE_URL: 'postgres:///issued' },
    nodeIssuedPorts: { FIXTURE_PORT: '41000' },
    project: boundReleaseProject({
      ...fixture.project,
      environmentNames: { database: ['DATABASE_URL'], ports: ['FIXTURE_PORT'] },
      processes: fixture.project.processes.map((process) => ({
        ...process,
        portEnv: ['FIXTURE_PORT'],
      })),
    }),
  });
  const root = path.join(fixture.runtimeRoot, 'releases', 'b'.repeat(40));

  const context = databaseInspectionContextFor(
    options,
    await readReleasePrivateEnvironment(options),
    root,
  );

  expect(context.releaseRoot).toBe(root);
  expect(context.environment.DATABASE_URL).toBe('postgres:///issued');
  expect(context.environment.FIXTURE_PORT).toBe('41000');
  expect(context.environment.DEVKIT_RELEASE_SHA).toBe(fixture.sha);
  expect(context.environment.DEVKIT_RELEASE_ROOT).toBe(root);
  expect(context.environment.DEVKIT_RELEASE_STATE_ROOT).toBe(
    createReleaseLayout(options).stateRoot,
  );
  expect(releaseEnvironmentFor(fixture.options).DATABASE_URL).toBeUndefined();
});

/*
 * The release identity is the engine's alone: a unit hands it to a process only by
 * `Environment=`, which systemd lets an `EnvironmentFile=` override, so the private file may
 * not name it at all rather than be overridden at one start and win at another.
 */
test('a private file that names the release identity is refused by name', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(
    fixture.environmentFile,
    `DATABASE_URL=postgres://fixture/db\n${RELEASE_SHA_ENV}=from-file\nDEVKIT_RELEASE_ROOT=file\n`,
    { mode: 0o600 },
  );
  await expect(readReleasePrivateEnvironment(fixture.options)).rejects.toThrow(
    `Production environment sets a name the engine reserves: ${RELEASE_SHA_ENV}, DEVKIT_RELEASE_ROOT`,
  );
});
