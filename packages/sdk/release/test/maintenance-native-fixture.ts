import { beforeAll } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256, writeFileExactMode } from 'stitchdevkit';
import type { z } from 'zod';
import { preparedTreeDigest } from '../../../../test/fixtures/prepared-sdk.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { DatabaseMaintenanceEvidenceSchema } from '../src/engine/database-evidence-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { cachedCompilation } from './fixtures/compiled-binary.ts';
import {
  MaintenanceFixtureConfigurationSchema,
  MaintenanceFixtureStateSchema,
  maintenanceVerificationEntrypoint,
} from './fixtures/maintenance-verification-config.ts';
import { owningPackageRoot, sourceDigest } from './fixtures/source-digest.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function fixture(
  fault: z.infer<typeof MaintenanceFixtureConfigurationSchema>['fault'] = 'none',
) {
  const f = await createReleaseFixture();
  const processDeclaration = f.project.processes[0];
  if (!processDeclaration) throw new Error('Fixture process is missing');
  const config = MaintenanceFixtureConfigurationSchema.parse({
    ...f,
    process: processDeclaration,
    plan: { ...f.options.plan, probes: ['local', 'public'] },
    stateFile: path.join(f.root, 'state.json'),
    databaseFile: path.join(f.root, 'database.json'),
    eventsFile: path.join(f.root, 'events'),
    fault,
  });
  const configFile = path.join(f.root, 'config.json');
  await writeFile(configFile, JSON.stringify(config));
  await writeFile(
    config.stateFile,
    JSON.stringify({
      surface: 'inactive',
      processes: { [processDeclaration.name]: 'running' },
      snapshots: {},
      migrations: 0,
    }),
  );
  await writeFile(
    config.databaseFile,
    JSON.stringify({
      schema: 'old',
      items: [
        { id: 1, value: 'complete fixture data' },
        { id: 2, value: 'second row' },
      ],
    }),
  );
  await writeFile(config.eventsFile, '');
  /* The deployment its node is asked about, by the identity the node holds it under. */
  const observation: ReleaseProject['observation'] = {
    enabled: true,
    deploymentId: 'primary',
    environment: 'production',
  };
  const project = { ...f.project, observation };
  return { ...f, project, config, configFile };
}
async function result(f: Awaited<ReturnType<typeof fixture>>) {
  const stateRoot = path.join(f.runtimeRoot, 'state');
  return {
    state: MaintenanceFixtureStateSchema.parse(
      JSON.parse(await readFile(f.config.stateFile, 'utf8')),
    ),
    events: (await readFile(f.config.eventsFile, 'utf8')).trim().split('\n'),
    attempt: ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(path.join(stateRoot, 'runtime/attempt.json'), 'utf8')),
    ),
    maintenance: DatabaseMaintenanceEvidenceSchema.parse(
      JSON.parse(
        await readFile(
          path.join(stateRoot, 'runtime/database-maintenance', `${f.sha}.json`),
          'utf8',
        ),
      ),
    ),
  };
}

/** Content-addressed cache key for the compiled maintenance verification runner. */
async function maintenanceBinaryName(entrypoint: string): Promise<string> {
  const sourceRoot = path.dirname(
    Bun.resolveSync('stitchdevkit/release', import.meta.dir),
  );
  const packageRoot = await owningPackageRoot(sourceRoot);
  const tree = packageRoot === null ? null : await preparedTreeDigest(packageRoot);
  const sdkKey =
    tree !== null && packageRoot !== null
      ? ['prepared-tree', tree, path.relative(packageRoot, sourceRoot)].join('\0')
      : `source:${await sourceDigest(sourceRoot)}`;
  const fixtureDir = path.dirname(entrypoint);
  const fixtureInputs = [
    entrypoint,
    path.join(fixtureDir, 'maintenance-verification-config.ts'),
    path.join(fixtureDir, 'bound-release-project.ts'),
  ];
  const hash = createHash('sha256');
  hash.update(
    [
      'maintenance-verification-cli-bundle-v1',
      sdkKey,
      Bun.version,
      process.execPath,
      process.platform,
      process.arch,
    ].join('\0'),
  );
  for (const file of fixtureInputs) {
    hash.update('\0');
    hash.update(path.basename(file));
    hash.update('\0');
    hash.update(await readFile(file));
  }
  return `maintenance-verification-cli-${hash.digest('hex').slice(0, 16)}`;
}

/** Each suite owns its compiled runner and cleanup, even without module isolation. */
export function maintenanceNativeFixture() {
  const tempRoot = temporaryRoots({ lifetime: 'file' });
  let binary: string;
  let runnerSha256: string;
  beforeAll(async () => {
    const binaryRoot = await tempRoot('maintenance-native-');
    binary = path.join(binaryRoot, 'runner.mjs');
    const entrypoint = maintenanceVerificationEntrypoint();
    await cachedCompilation({
      name: await maintenanceBinaryName(entrypoint),
      destination: binary,
      compileInto: async (staged, scratch) => {
        const bundled = path.join(scratch, 'runner.mjs');
        await runStageCommand({
          command: process.execPath,
          args: ['build', '--target=bun', '--minify', entrypoint, '--outfile', bundled],
          cwd: path.join(import.meta.dir, '..'),
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        });
        const script = await readFile(bundled, 'utf8');
        await writeFileExactMode(staged, `#!${process.execPath}\n${script}`, {
          mode: 0o755,
        });
      },
    });
    await chmod(binary, 0o755);
    runnerSha256 = await fileSha256(binary);
  }, 180_000);

  async function invoke(
    f: Awaited<ReturnType<typeof fixture>>,
    command = 'auto',
    extraArgs?: string[],
    invocationId?: string,
  ) {
    const args = extraArgs
      ? [command, ...extraArgs]
      : [
          command,
          '--sha',
          f.sha,
          '--plan',
          JSON.stringify(f.config.plan),
          '--runner-sha256',
          runnerSha256,
          '--transport-run-id',
          'fixture-native-run',
        ];
    if (invocationId) args.push('--invocation-id', invocationId);
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess([binary, ...args], process.cwd(), {
      exact: true,
      environmentWith: {
        DEVKIT_FIXTURE_CONFIG: f.configFile,
        HOME: f.root,
        XDG_CONFIG_HOME: path.join(f.root, 'config'),
      },
    });
    return { code, stdout, stderr };
  }
  return { fixture, invoke, result };
}
