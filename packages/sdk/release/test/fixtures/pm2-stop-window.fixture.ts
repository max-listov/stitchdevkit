import { expect, test } from 'bun:test';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/pm2.ts';
import {
  isCanonicalPm2App,
  isEngineBoundPm2App,
} from '../../src/adapters/pm2-definition.ts';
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

/** Longer than PM2's 1600 ms default, shorter than the declared window. */
const DRAIN_MS = 2_800;
const DECLARED_WINDOW_MS = 12_000;

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

/** The first PM2 call spawns its daemon and prints a banner; a reader of `jlist` must not be that call. */
async function startDaemon(cwd: string) {
  await runStageCommand({
    command: 'pm2',
    args: ['ping'],
    cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
}

async function stopsAProcessThatDrains(name: string, stopTimeoutMs: number | undefined) {
  const fixture = await createReleaseFixture();
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  const releaseRoot = path.join(fixture.runtimeRoot, 'releases', fixture.sha);
  await mkdir(releaseRoot, { recursive: true });
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  await startDaemon(releaseRoot);
  const ready = path.join(stateRoot, `${name}-ready`);
  const drained = path.join(stateRoot, `${name}-drained`);
  await writeFile(
    path.join(releaseRoot, 'worker.js'),
    `const fs = require('node:fs');
const stop = () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(drained)}, 'drained'); process.exit(0); }, ${DRAIN_MS});
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
setInterval(() => {}, 1000);`,
  );
  const supervisor = createPm2Supervisor();
  const project = defineReleaseProject({
    ...fixture.project,
    processSupervisor: supervisor,
    processes: [
      {
        name,
        cwd: '.',
        executable: 'worker.js',
        interpreter: process.execPath,
        outputs: ['worker.js'],
        stateRootEnv: [],
        statePathsEnv: {},
        ...(stopTimeoutMs === undefined ? {} : { stopTimeoutMs }),
        logs: {
          out: `logs/${name}-out.log`,
          error: `logs/${name}-error.log`,
          combined: `logs/${name}-combined.log`,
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
  const activate = async () =>
    supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: [name],
      targetBindingStrategy: 'disruptive',
      bindings: { [name]: binding },
      actions: { [name]: 'reconcile' },
      before: await supervisor.inspect(context),
      async switchCurrent() {},
    } satisfies ReleaseProcessActivationInput);
  await activate();
  await until(() => exists(ready), 5_000, 'PM2 worker did not become ready');
  const app = (await readApps(project)).find((entry) => entry.name === name);
  if (!app || !isEngineBoundPm2App(app)) throw new Error('PM2 worker is not registered');
  const killTimeout = app.pm2_env.kill_timeout;
  const canonical = isCanonicalPm2App(context, app, binding);
  const alien = isCanonicalPm2App(
    context,
    { ...app, pm2_env: { ...app.pm2_env, kill_timeout: DECLARED_WINDOW_MS - 1 } },
    binding,
  );
  const longer = isCanonicalPm2App(
    context,
    { ...app, pm2_env: { ...app.pm2_env, kill_timeout: DECLARED_WINDOW_MS + 1 } },
    binding,
  );
  // A second reconcile deletes the registered process: pm2 signals it and waits for its exit.
  await activate();
  const waited = await exists(drained);
  return { killTimeout, canonical, alien, longer, waited };
}

test('real PM2 waits for a process to drain inside its declared stop window', async () => {
  const declared = await stopsAProcessThatDrains('stop-declared', DECLARED_WINDOW_MS);
  expect(declared.killTimeout).toBe(DECLARED_WINDOW_MS);
  expect(declared.canonical).toBe(true);
  expect(declared.alien).toBe(false);
  expect(declared.longer).toBe(true);
  expect(declared.waited).toBe(true);
  const undeclared = await stopsAProcessThatDrains('stop-undeclared', undefined);
  // PM2 keeps its own default (1600 ms) and does not report it as a setting.
  expect(undeclared.killTimeout).toBeUndefined();
  expect(undeclared.canonical).toBe(true);
  expect(undeclared.waited).toBe(false);
  console.log('NATIVE_PM2_STOP_WINDOW_VERIFIED');
}, 60_000);
