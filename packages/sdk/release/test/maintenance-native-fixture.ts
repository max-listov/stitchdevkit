import { beforeAll } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from 'stitchdevkit';
import type { z } from 'zod';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { DatabaseMaintenanceEvidenceSchema } from '../src/engine/database-evidence-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import {
  MaintenanceFixtureConfigurationSchema,
  MaintenanceFixtureStateSchema,
  maintenanceVerificationEntrypoint,
} from './fixtures/maintenance-verification-config.ts';
import { createReleaseFixture } from './project-fixture.ts';

export async function fixture(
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
export async function result(f: Awaited<ReturnType<typeof fixture>>) {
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

/** Each suite owns its compiled runner and cleanup, even without module isolation. */
export function maintenanceNativeFixture() {
  const tempRoot = temporaryRoots({ lifetime: 'file' });
  let binary: string;
  let runnerSha256: string;
  beforeAll(async () => {
    const binaryRoot = await tempRoot('maintenance-native-');
    binary = path.join(binaryRoot, 'runner');
    await runStageCommand({
      command: process.execPath,
      args: [
        'build',
        '--compile',
        maintenanceVerificationEntrypoint(),
        '--outfile',
        binary,
      ],
      cwd: path.join(import.meta.dir, '..'),
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    runnerSha256 = await fileSha256(binary);
  }, 120_000);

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
