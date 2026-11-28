import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { z } from 'zod';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { portableProject } from './portable-project.ts';

const temp = temporaryRoots();

export async function pm2PrivateRuntimeFixture() {
  const root = await temp('pm2-private-runtime-');
  const sha = 'a'.repeat(40);
  const releaseRoot = path.join(root, 'release');
  const stateRoot = path.join(root, 'state');
  const environmentFile = path.join(root, 'private.env');
  const first = portableProject.processes[0];
  if (!first) throw new Error('Fixture process missing');
  const project = defineReleaseProject({
    ...portableProject,
    runtimeRoot: root,
    environmentFile,
    environmentNames: {
      required: ['RUNTIME_KEY'],
      ports: ['SERVICE_PORT'],
      database: ['DATABASE_URL'],
    },
    processes: [
      {
        ...first,
        cwd: '.',
        executable: 'app',
        outputs: ['app'],
        portEnv: ['SERVICE_PORT'],
        environment: { FIXED_SETTING: 'retained-setting' },
      },
    ],
  });
  const context: ReleaseProcessContext = {
    project,
    sha,
    releaseRoot,
    stateRoot,
    currentLink: path.join(root, 'current'),
    issuedPorts: { SERVICE_PORT: '31000' },
    issuedDatabase: { DATABASE_URL: 'issued-database' },
  };
  await mkdir(releaseRoot);
  await writeFile(
    environmentFile,
    [
      'RUNTIME_KEY=private-runtime-fixture',
      'DATABASE_URL=file-database',
      'SERVICE_PORT=file-port',
      'DEVKIT_RELEASE_SHA=file-sha',
      'DEVKIT_RELEASE_ROOT=/wrong-release',
      'DEVKIT_RELEASE_STATE_ROOT=/wrong-state',
      'RUNTIME_DATA_ROOT=/wrong-data',
      'FIXED_SETTING=file-setting',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  const generation = createRuntimeGeneration(context, first.name);
  const binding = { sha, releaseRoot, runtimeGeneration: generation, outputs: {} };
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const captured = path.join(root, 'ecosystem.json');
  const calls = path.join(root, 'mutations.jsonl');
  const cli = path.join(root, 'cli.json');
  await writeFileExactMode(
    path.join(bin, 'pm2'),
    `#!${process.execPath}
import {appendFile,copyFile,writeFile} from 'node:fs/promises';
const operation=process.argv[2];
if(operation==='jlist')console.log('[]');
else{
 await appendFile(${JSON.stringify(calls)},JSON.stringify(operation)+'\\n');
 if(operation==='start'||operation==='reload'){
  await copyFile(process.argv[3],${JSON.stringify(captured)});
  await writeFile(${JSON.stringify(cli)},JSON.stringify({privateKey:process.env.RUNTIME_KEY??null,operatorOnly:process.env.OPERATOR_ONLY??null}));
 }
}
`,
    { mode: 0o755 },
  );
  return {
    root,
    context,
    environmentFile,
    generation,
    binding,
    name: first.name,
    activationEnvironment: {
      PATH: `${bin}:/usr/bin:/bin`,
      PM2_HOME: path.join(root, 'pm2'),
      OPERATOR_ONLY: 'caller-only',
      DEVKIT_APPLICATION_ACTIVATION_CONTEXT: 'canonical-context',
    },
    async application() {
      const value = z
        .object({
          apps: z.array(z.object({ env: z.record(z.string(), z.string()) })).length(1),
        })
        .parse(JSON.parse(await readFile(captured, 'utf8')));
      const app = value.apps[0];
      if (!app) throw new Error('Captured application missing');
      return app;
    },
    async cli() {
      return JSON.parse(await readFile(cli, 'utf8'));
    },
    async mutations() {
      return Bun.file(calls).exists();
    },
  };
}
