import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/pm2.ts';
import { isCanonicalPm2App } from '../../src/adapters/pm2-definition.ts';
import { readApps } from '../../src/adapters/pm2-inspection.ts';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../../src/engine/command.ts';
import { createReleaseFixture } from '../project-fixture.ts';

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function pm2(args: string[], cwd: string) {
  return runStageCommand({
    command: 'pm2',
    args,
    cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
}

test('an entry with top-level await starts under PM2 from its declared interpreter', async () => {
  const fixture = await createReleaseFixture();
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  const releaseRoot = path.join(fixture.runtimeRoot, 'releases', fixture.sha);
  await mkdir(releaseRoot, { recursive: true });
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  await pm2(['ping'], releaseRoot);
  const ready = path.join(stateRoot, 'ready');
  const entry = path.join(releaseRoot, 'server.ts');
  await writeFile(
    entry,
    `import { writeFileSync } from 'node:fs';
await new Promise((resolve) => setTimeout(resolve, 10));
writeFileSync(process.argv[2] ?? ${JSON.stringify(ready)}, 'ready');
setInterval(() => {}, 1000);
`,
  );

  /* Control: the same entry handed to PM2 with the interpreter by name never comes up. */
  const namedReady = path.join(stateRoot, 'named-ready');
  await pm2(
    [
      'start',
      entry,
      '--name',
      'named-interpreter',
      '--interpreter',
      process.execPath,
      '--no-autorestart',
      '--',
      namedReady,
    ],
    releaseRoot,
  );
  // sleeps: the time a started entry takes to write its ready file; the control asserts it never does, so there is no fact to wait for.
  await Bun.sleep(2_000);
  expect(await exists(namedReady)).toBe(false);
  await pm2(['delete', 'named-interpreter'], releaseRoot);

  const supervisor = createPm2Supervisor();
  const project = defineReleaseProject({
    ...fixture.project,
    processSupervisor: supervisor,
    processes: [
      {
        name: 'awaiting-server',
        cwd: '.',
        executable: 'server.ts',
        interpreter: process.execPath,
        outputs: ['server.ts'],
        stateRootEnv: [],
        statePathsEnv: {},
        logs: {
          out: 'logs/out.log',
          error: 'logs/error.log',
          combined: 'logs/combined.log',
        },
      },
    ],
  });
  const context: ReleaseProcessContext = {
    project,
    sha: fixture.sha,
    releaseRoot,
    stateRoot,
    currentLink: path.join(fixture.runtimeRoot, 'current'),
  };
  const binding = { sha: fixture.sha, releaseRoot, outputs: {} };
  await supervisor.activate(context, {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    selectedProcesses: ['awaiting-server'],
    targetBindingStrategy: 'disruptive',
    bindings: { 'awaiting-server': binding },
    actions: { 'awaiting-server': 'reconcile' },
    before: await supervisor.inspect(context),
    async switchCurrent() {},
  } satisfies ReleaseProcessActivationInput);
  await until(() => exists(ready), 10_000, 'the awaiting server did not come up');
  expect(await readFile(ready, 'utf8')).toBe('ready');
  const app = (await readApps(project)).find((entry) => entry.name === 'awaiting-server');
  if (!app) throw new Error('the awaiting server is not registered');
  expect(app.pm2_env.pm_exec_path).toBe(process.execPath);
  expect(app.pm2_env.exec_interpreter).toBe('none');
  expect(isCanonicalPm2App(context, app, binding)).toBe(true);
  const snapshot = (await supervisor.inspect(context))['awaiting-server'];
  expect(snapshot?.executable).toBe(entry);
  console.log('NATIVE_PM2_TOP_LEVEL_AWAIT_VERIFIED');
}, 60_000);
