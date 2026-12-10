import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { computeArtifactIdentity } from '../src/artifact/hermetic-artifact.ts';
import type { ReleaseCommand } from '../src/contract/command-schema.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { packReleaseArtifact } from '../src/engine/release-artifact.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

const PRIVATE_VALUE = 'runtime-private-sentinel-not-a-build-input';
const FILE_DATABASE = 'postgres:///private_runtime_fixture';

/** Only booleans leave the command; runtime values never enter diagnostics or outputs. */
function observation(
  file: string,
  expectedDatabase: string,
  build = false,
): ReleaseCommand {
  return {
    executable: 'bun',
    args: [
      '-e',
      [
        `await Bun.write(${JSON.stringify(file)}, JSON.stringify({`,
        'privateValue: process.env.FIXTURE_RUNTIME_PRIVATE !== undefined,',
        'privateDatabase: process.env.DATABASE_URL !== undefined,',
        `privateFileDatabase: process.env.DATABASE_URL === (await Bun.file(${JSON.stringify(expectedDatabase)}).text()),`,
        "environmentFile: await Bun.file('.env').exists(),",
        '}));',
        ...(build ? ["await import('./scripts/build.ts');"] : []),
      ].join('\n'),
    ],
  };
}

test('portable build, source/database gates and packed artifact receive no private runtime file values', async () => {
  const fixture = await createReleaseFixture();
  const ambientDatabasePresent = Bun.env.DATABASE_URL !== undefined;
  await writeFile(
    fixture.environmentFile,
    `DATABASE_URL=${FILE_DATABASE}\nFIXTURE_RUNTIME_PRIVATE=${PRIVATE_VALUE}\n`,
  );
  const logs = {
    source: path.join(fixture.root, 'source-gate-observation'),
    database: path.join(fixture.root, 'database-gate-observation'),
    build: path.join(fixture.root, 'build-observation'),
  };
  const expectedDatabase = path.join(fixture.root, 'expected-private-database');
  await writeFile(expectedDatabase, FILE_DATABASE);
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    plan: { ...fixture.options.plan, gates: ['a-source-env', 'z-database-env'] },
    project: boundReleaseProject({
      ...fixture.project,
      buildMode: 'portable-artifact',
      componentCommands: {
        gates: {
          'a-source-env': {
            ...observation(logs.source, expectedDatabase),
            phase: 'validate',
            dependsOn: [],
          },
          'z-database-env': {
            ...observation(logs.database, expectedDatabase),
            phase: 'validate',
            dependsOn: [],
            reads: ['database'],
          },
        },
        builds: { 'fixture-build': observation(logs.build, expectedDatabase, true) },
      },
    }),
  });

  await runRelease(options);

  for (const file of Object.values(logs)) {
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      privateValue: false,
      privateDatabase: file === logs.build ? false : ambientDatabasePresent,
      privateFileDatabase: false,
      environmentFile: false,
    });
  }
  const { releaseRoot } = createReleaseLayout(options);
  const artifactRoot = path.join(fixture.root, 'packed-artifact');
  const manifest = await packReleaseArtifact({
    artifactRoot,
    identity: computeArtifactIdentity({
      release: computeReleaseIdentity({ sha: fixture.sha, buildInputFingerprints: {} }),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    }),
    gates: await executedGatesFor({
      project: options.project,
      releaseRoot,
      plan: options.plan,
    }),
  });

  expect(manifest.files.map((file) => file.path)).toEqual(['build-output']);
  expect(await pathExists(path.join(artifactRoot, '.env'))).toBeFalse();
  const files = await Array.fromAsync(
    new Bun.Glob('**/*').scan({ cwd: artifactRoot, onlyFiles: true, dot: true }),
  );
  expect(files.length).toBeGreaterThanOrEqual(3);
  for (const file of files) {
    const bytes = await readFile(path.join(artifactRoot, file), 'utf8');
    expect(bytes).not.toContain(PRIVATE_VALUE);
    expect(bytes).not.toContain(FILE_DATABASE);
  }
}, 60_000);

test('the environment recorder detects the exact private database even when an ambient database exists', async () => {
  const fixture = await createReleaseFixture();
  const expectedDatabase = path.join(fixture.root, 'expected-private-database');
  const observed = path.join(fixture.root, 'injected-private-database-observation');
  await writeFile(expectedDatabase, FILE_DATABASE);
  const command = observation(observed, expectedDatabase);
  const run = await runProcess([command.executable, ...command.args], fixture.root, {
    environmentWith: { DATABASE_URL: FILE_DATABASE },
  });
  expect(run.exitCode).toBe(0);
  expect(run.stderr).toBe('');
  expect(JSON.parse(await readFile(observed, 'utf8'))).toMatchObject({
    privateDatabase: true,
    privateFileDatabase: true,
  });
});
