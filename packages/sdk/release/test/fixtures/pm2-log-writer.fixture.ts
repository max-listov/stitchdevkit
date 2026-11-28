import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/pm2.ts';
import {
  hasProvenPm2BootDefinition,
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
import {
  createRuntimeGeneration,
  generationEnvironment,
} from '../../src/runtime/generation.ts';
import { RuntimeGenerationSchema } from '../../src/runtime/generation-contract.ts';
import { createReleaseFixture } from '../project-fixture.ts';

/** A generation an earlier DevKit recorded: PM2 was given its interpreter by name. */
function namedInterpreterGeneration(context: ReleaseProcessContext, processName: string) {
  const { digest: _digest, ...current } = createRuntimeGeneration(context, processName);
  const { launch: _launch, ...boot } = current.boot;
  const content = { ...current, boot };
  return RuntimeGenerationSchema.parse({ ...content, digest: canonicalDigest(content) });
}

const name = 'fixture-api';
const bodies = [
  'plain-ready',
  '{"event":"ready"}',
  'multi-first',
  'multi-second',
  'error-first',
  'error-second',
];

async function verifyLines(file: string, prefix: string, before: number, after: number) {
  const text = await readFile(file, 'utf8');
  expect(text.startsWith(prefix)).toBe(true);
  const lines = text.slice(prefix.length).trim().split('\n');
  expect(lines.length).toBe(bodies.length);
  for (const body of bodies) {
    const line = lines.find((entry) => entry.endsWith(body));
    if (!line) throw new Error(`Missing fixture line: ${body}`);
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}): /.exec(
      line,
    );
    const timestamp = match?.[1];
    if (!timestamp) throw new Error(`Missing explicit offset: ${line}`);
    expect(timestamp.endsWith('+07:00')).toBe(true);
    const instant = Date.parse(timestamp);
    expect(Date.parse(new Date(instant).toISOString())).toBe(instant);
    expect(Date.parse(timestamp)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(timestamp)).toBeLessThanOrEqual(after);
  }
}

async function refuseUnselectedMigration(
  context: ReleaseProcessContext,
  oldContext: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
) {
  const predecessor = context.project.processes[0];
  if (!predecessor) throw new Error('PM2 fixture declaration missing');
  const unselected = 'fixture-unselected';
  const project = defineReleaseProject({
    ...context.project,
    processes: [
      ...context.project.processes,
      {
        ...predecessor,
        name: unselected,
        logs: {
          out: 'logs/unselected-out.log',
          error: 'logs/unselected-error.log',
          combined: 'logs/unselected-combined.log',
        },
      },
    ],
  });
  const expanded = { ...context, project };
  const retained = { ...oldContext, project };
  const generation = namedInterpreterGeneration(retained, unselected);
  await writeFile(
    path.join(oldContext.releaseRoot, '.release.json'),
    JSON.stringify({
      sha: oldContext.sha,
      runtimeGenerations: {
        [name]: namedInterpreterGeneration(oldContext, name),
        [unselected]: generation,
      },
    }),
  );
  const config = path.join(oldContext.releaseRoot, 'unselected.json');
  await writeFile(
    config,
    JSON.stringify({
      apps: [
        {
          name: unselected,
          script: generation.boot.executable,
          cwd: generation.boot.cwd,
          interpreter: process.execPath,
          env: generationEnvironment(retained, unselected, {
            sha: oldContext.sha,
            releaseRoot: oldContext.releaseRoot,
            runtimeGeneration: generation,
          }),
          out_file: path.join(context.stateRoot, generation.process.logs.out),
          error_file: path.join(context.stateRoot, generation.process.logs.error),
          log_file: path.join(context.stateRoot, generation.process.logs.combined),
        },
      ],
    }),
  );
  await runStageCommand({
    command: 'pm2',
    args: ['start', config],
    cwd: oldContext.releaseRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  const log = path.join(context.stateRoot, generation.process.logs.combined);
  await waitForRecords(log, '');
  const before = await context.project.processSupervisor.inspect(expanded);
  const bytes = await readFile(log, 'utf8');
  const mutation = {
    ...input,
    actions: { [name]: 'reconcile', [unselected]: 'skip' },
    bindings: {
      ...input.bindings,
      [unselected]: {
        sha: oldContext.sha,
        releaseRoot: oldContext.releaseRoot,
        runtimeGeneration: generation,
        outputs: {},
      },
    },
    before,
  } satisfies ReleaseProcessActivationInput;
  await expect(
    context.project.processSupervisor.activate(expanded, mutation),
  ).rejects.toThrow(`non-canonical runtime binding: ${unselected}`);
  expect(await context.project.processSupervisor.inspect(expanded)).toEqual(before);
  expect(await readFile(log, 'utf8')).toBe(bytes);
  expect(
    await readFile(path.join(context.stateRoot, 'logs/combined.log'), 'utf8'),
  ).not.toMatch(/^\d{4}-/);
  await runStageCommand({
    command: 'pm2',
    args: ['delete', unselected],
    cwd: oldContext.releaseRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
}

async function waitForRecords(file: string, prefix: string) {
  await until(
    async () =>
      (await readFile(file, 'utf8')).slice(prefix.length).trim().split('\n').length >=
      bodies.length,
    5_000,
    'PM2 fixture records did not arrive',
  );
}

test('real PM2 keeps historical bytes and proves its canonical writer', async () => {
  const fixture = await createReleaseFixture();
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  const oldSha = 'a'.repeat(40);
  const oldRoot = path.join(fixture.runtimeRoot, 'releases', oldSha);
  const releaseRoot = path.join(fixture.runtimeRoot, 'releases', fixture.sha);
  for (const directory of [oldRoot, releaseRoot, path.join(stateRoot, 'logs')])
    await mkdir(directory, { recursive: true });
  const code = `setTimeout(() => {
process.stdout.write('plain-ready\\n');
process.stdout.write('{"event":"ready"}\\n');
process.stdout.write('multi-first\\nmulti-second\\n');
process.stderr.write('error-first\\nerror-second\\n');
}, 30); setInterval(() => {}, 1000);`;
  for (const root of [oldRoot, releaseRoot])
    await writeFile(path.join(root, 'worker.js'), code);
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
  const oldContext = { ...context, sha: oldSha, releaseRoot: oldRoot };
  const generation = namedInterpreterGeneration(oldContext, name);
  await writeFile(
    path.join(oldRoot, '.release.json'),
    JSON.stringify({ sha: oldSha, runtimeGenerations: { [name]: generation } }),
  );
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({
      sha: context.sha,
      runtimeGenerations: { [name]: createRuntimeGeneration(context, name) },
    }),
  );
  const oldConfig = path.join(oldRoot, 'ecosystem.json');
  await writeFile(
    oldConfig,
    JSON.stringify({
      apps: [
        {
          name,
          script: path.join(oldRoot, 'worker.js'),
          cwd: oldRoot,
          interpreter: process.execPath,
          env: generationEnvironment(oldContext, name, {
            sha: oldSha,
            releaseRoot: oldRoot,
          }),
          out_file: path.join(stateRoot, 'logs/out.log'),
          error_file: path.join(stateRoot, 'logs/error.log'),
          log_file: path.join(stateRoot, 'logs/combined.log'),
        },
      ],
    }),
  );
  await runStageCommand({
    command: 'pm2',
    args: ['start', oldConfig],
    cwd: oldRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  const log = path.join(stateRoot, 'logs/combined.log');
  await waitForRecords(log, '');
  const historical = await readFile(log, 'utf8');
  expect(historical).not.toMatch(/^\d{4}-/);
  const oldApp = (await readApps(project))[0];
  if (!oldApp || !isEngineBoundPm2App(oldApp))
    throw new Error('Historical fixture absent');
  const historicalBinding = {
    sha: oldSha,
    releaseRoot: oldRoot,
    runtimeGeneration: generation,
    outputs: {},
  };
  expect(hasProvenPm2BootDefinition(context, oldApp, historicalBinding)).toBe(true);
  expect(isCanonicalPm2App(context, oldApp, historicalBinding)).toBe(false);
  expect(
    hasProvenPm2BootDefinition(
      context,
      {
        ...oldApp,
        pm2_env: { ...oldApp.pm2_env, pm_exec_path: path.join(releaseRoot, 'worker.js') },
      },
      historicalBinding,
    ),
  ).toBe(false);
  const binding = { sha: fixture.sha, releaseRoot, outputs: {} };
  const input: ReleaseProcessActivationInput = {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    selectedProcesses: [name],
    targetBindingStrategy: 'disruptive',
    bindings: { [name]: binding },
    actions: { [name]: 'reconcile' },
    before: await supervisor.inspect(context),
    async switchCurrent() {},
  };
  const planned = await supervisor.plan(context, input);
  expect(planned[name]).toEqual({ action: 'reconcile', reason: 'definition-drift' });
  await refuseUnselectedMigration(context, oldContext, input);
  let prefix = historical;
  for (const phase of ['start', 'reload', 'rollback']) {
    const targetContext = phase === 'rollback' ? oldContext : context;
    const targetBinding = phase === 'rollback' ? historicalBinding : binding;
    const before = Date.now();
    const result = await supervisor.activate(targetContext, {
      ...input,
      sameRelease: phase === 'reload',
      bindings: { [name]: targetBinding },
      actions: { [name]: phase === 'reload' ? 'reload' : 'reconcile' },
      before: await supervisor.inspect(targetContext),
    });
    await waitForRecords(log, prefix);
    await verifyLines(log, prefix, before, Date.now());
    expect(result.after[name]?.definitionCanonical).toBe(true);
    const app = (await readApps(project))[0];
    if (!app) throw new Error('Canonical fixture absent');
    expect(isCanonicalPm2App(targetContext, app, targetBinding)).toBe(true);
    prefix = await readFile(log, 'utf8');
  }
  console.log('NATIVE_PM2_WRITER_START_RELOAD_ROLLBACK_VERIFIED');
}, 30_000);
