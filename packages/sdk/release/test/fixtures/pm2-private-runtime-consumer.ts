import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { declaredEnvironment, requireExitZero, runFiniteCommand } from 'stitchdevkit';
import { z } from 'zod';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import {
  defineReleaseProject,
  ProcessActivationEvidenceSchema,
  readPrivateRuntimeEnvironment,
} from '../../src/index.ts';
import { isolatedPm2 } from './pm2-isolated.ts';
import { assertStoppedPrivateRuntimeRefused } from './pm2-private-runtime-stopped.ts';
import { portableProject } from './portable-project.ts';

const root = process.argv[2];
if (!root || Bun.env.PM2_HOME !== path.join(root, 'pm2'))
  throw new Error('The consumer needs its exact isolated PM2 home');
const stateRoot = path.join(root, 'state');
const sha = 'a'.repeat(40);
const releaseRoot = path.join(root, 'releases', sha);
const environmentFile = path.join(root, 'private.env');
const observed = path.join(root, 'observed.json');
await mkdir(releaseRoot, { recursive: true });
await mkdir(stateRoot);
const program = path.join(root, 'app.ts');
await writeFile(
  program,
  `
import {rename} from 'node:fs/promises';
const once=process.argv[2]==='--once';
const output=process.argv[once?3:2];
if(!process.env.RUNTIME_KEY||!process.env.DATABASE_URL||!process.env.SERVICE_PORT)process.exit(64);
await Bun.write(output+'.pending',JSON.stringify(Object.fromEntries(['RUNTIME_KEY','DATABASE_URL','SERVICE_PORT','FIXED_SETTING','DEVKIT_RELEASE_SHA','DEVKIT_RELEASE_ROOT','DEVKIT_RELEASE_STATE_ROOT','DEVKIT_APPLICATION_ACTIVATION_CONTEXT','OPERATOR_ONLY'].map(key=>[key,process.env[key]??null]))));
await rename(output+'.pending',output);
if(!once)setInterval(()=>{},1000);
`,
);
const binary = path.join(releaseRoot, 'app');
requireExitZero(
  await runFiniteCommand({
    argv: [
      process.execPath,
      'build',
      '--compile',
      '--no-compile-autoload-dotenv',
      program,
      '--outfile',
      binary,
    ],
    cwd: root,
    environment: declaredEnvironment({ PATH: Bun.env.PATH ?? '' }),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 65536 } },
    timeoutMs: 60000,
  }),
  'compile independent application',
);
const direct = (values: Record<string, string>) =>
  runFiniteCommand({
    argv: [binary, '--once', path.join(root, 'direct.json')],
    cwd: releaseRoot,
    environment: declaredEnvironment(values),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 65536 } },
    timeoutMs: 10000,
  });
assert.equal((await direct({})).exitCode, 64);
assert.equal(
  (
    await direct({
      RUNTIME_KEY: 'independent-control',
      DATABASE_URL: 'independent-database',
      SERVICE_PORT: '31000',
    })
  ).exitCode,
  0,
);
const privateFile = (value = 'private-runtime-fixture') =>
  writeFile(
    environmentFile,
    `RUNTIME_KEY=${value}\nDATABASE_URL=file-database-${value}\nSERVICE_PORT=file-port\nDEVKIT_RELEASE_SHA=file-sha\nDEVKIT_RELEASE_ROOT=/wrong-release\nDEVKIT_RELEASE_STATE_ROOT=/wrong-state\nFIXED_SETTING=file-setting\n`,
    { mode: 0o600 },
  );
await privateFile();
assert.equal(
  (await readFile(binary)).includes(Buffer.from('private-runtime-fixture')),
  false,
);
assert.equal(await Bun.file(path.join(releaseRoot, '.env')).exists(), false);
const first = portableProject.processes[0];
if (!first) throw new Error('Fixture process missing');
let coordinatorCalls = 0;
const supervisor = createPm2Supervisor({
  applicationLifecycle: {
    timeoutMs: 3000,
    async prepare() {
      coordinatorCalls++;
      await privateFile('changed-after-snapshot');
    },
  },
});
const project = defineReleaseProject({
  ...portableProject,
  runtimeRoot: root,
  environmentFile,
  processSupervisor: supervisor,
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
      args: [observed],
      outputs: ['app'],
      portEnv: ['SERVICE_PORT'],
      environment: { FIXED_SETTING: 'retained-setting' },
      stopExitPolicy: { kind: 'signal-exit-code', codes: [130, 143] },
      exclusiveResource: 'fixture:private-runtime',
    },
  ],
});
const context = {
  project,
  sha,
  releaseRoot,
  stateRoot,
  currentLink: path.join(root, 'current'),
  issuedPorts: { SERVICE_PORT: '31000' },
  issuedDatabase:
    process.argv[3] === 'issued' ? { DATABASE_URL: 'issued-database' } : undefined,
  activation: {
    invocationId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    activationId: crypto.randomUUID(),
    sha,
    purpose: 'activation',
  },
} satisfies Parameters<typeof supervisor.activate>[0];
const name = first.name;
const bindings = { [name]: { sha, releaseRoot, outputs: {} } };
/* The snapshot a release run reads once; the coordinator rewrites the file after it. */
const snapshot = await readPrivateRuntimeEnvironment(environmentFile);
const activation = {
  privateEnvironment: snapshot,
  sameRelease: false,
  previouslyVerified: false,
  targetBindingStrategy: 'disruptive',
  selectedProcesses: [name],
  bindings,
  before: {},
  actions: { [name]: 'reconcile' },
  async switchCurrent() {},
} satisfies Parameters<typeof supervisor.activate>[1];
const record = async () =>
  z
    .record(z.string(), z.string().nullable())
    .parse(JSON.parse(await readFile(observed, 'utf8')));
const failures: unknown[] = [];
try {
  const started = await supervisor.activate(context, activation);
  await until(() => Bun.file(observed).exists());
  const initial = await record();
  assert.equal(coordinatorCalls, 1);
  assert.equal(initial.RUNTIME_KEY, 'private-runtime-fixture');
  assert.equal(
    initial.DATABASE_URL,
    context.issuedDatabase ? 'issued-database' : 'file-database-private-runtime-fixture',
  );
  assert.equal(initial.SERVICE_PORT, '31000');
  assert.equal(initial.FIXED_SETTING, 'retained-setting');
  assert.equal(initial.DEVKIT_RELEASE_SHA, sha);
  assert.equal(initial.DEVKIT_RELEASE_ROOT, releaseRoot);
  assert.equal(initial.DEVKIT_RELEASE_STATE_ROOT, stateRoot);
  assert.equal(initial.OPERATOR_ONLY, null);
  assert.equal(initial.DEVKIT_APPLICATION_ACTIVATION_CONTEXT, '{}');
  assert.equal(JSON.stringify(started).includes('private-runtime-fixture'), false);
  assert.equal((await stat(path.join(root, 'pm2'))).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(root, 'pm2', 'dump.pm2'))).mode & 0o777, 0o600);
  assert.equal(await Bun.file(path.join(root, 'escaped-dump')).exists(), false);
  assert.equal(await Bun.file(path.join(root, 'escaped-backup')).exists(), false);
  assert.deepEqual(
    await supervisor.observeUndeclaredEnvironment?.(context, {
      evidence: ProcessActivationEvidenceSchema.parse({
        ...started,
        schemaVersion: 1,
        planDigest: 'c'.repeat(64),
        targetBindingStrategy: 'disruptive',
        selectedProcesses: [name],
        bindings,
        before: {},
        activatedAt: new Date().toISOString(),
      }),
      privateEnvironmentNames: Object.keys(snapshot),
    }),
    {},
  );
  const before = started.after[name];
  if (!before?.runtimeGeneration || !before.releaseEnvironment)
    throw new Error('Captured generation missing');
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({
      sha,
      runtimeGenerations: { [name]: before.runtimeGeneration },
      processActivation: {
        bindings: {
          [name]: {
            ...bindings[name],
            runtimeGeneration: before.runtimeGeneration,
            releaseEnvironment: before.releaseEnvironment,
          },
        },
      },
    }),
  );
  const nextRoot = path.join(root, 'releases', 'b'.repeat(40));
  await mkdir(nextRoot);
  const next = {
    ...context,
    sha: 'b'.repeat(40),
    releaseRoot: nextRoot,
    project: defineReleaseProject({
      ...project,
      processes: [
        {
          ...before.runtimeGeneration.process,
          environment: { FIXED_SETTING: 'future-setting' },
        },
      ],
    }),
  };
  await rm(observed);
  /* A later operation reads the file again and delivers what it holds now. */
  const later = await readPrivateRuntimeEnvironment(environmentFile);
  const restored = await supervisor.activate(next, {
    ...activation,
    privateEnvironment: later,
    sameRelease: true,
    previouslyVerified: true,
    before: started.after,
    bindings: {
      [name]: {
        sha,
        releaseRoot,
        outputs: {},
        runtimeGeneration: before.runtimeGeneration,
        releaseEnvironment: before.releaseEnvironment,
      },
    },
    actions: { [name]: 'reload' },
  });
  await until(() => Bun.file(observed).exists());
  const retained = await record();
  assert.equal(retained.RUNTIME_KEY, 'changed-after-snapshot');
  assert.equal(
    retained.DATABASE_URL,
    context.issuedDatabase ? 'issued-database' : 'file-database-changed-after-snapshot',
  );
  assert.equal(retained.FIXED_SETTING, 'retained-setting');
  assert.equal(retained.DEVKIT_RELEASE_SHA, sha);
  assert.equal(retained.DEVKIT_RELEASE_ROOT, releaseRoot);
  assert.equal(JSON.stringify(restored).includes('changed-after-snapshot'), false);
  const health = await supervisor.inspect({
    ...next,
    issuedPorts: undefined,
    issuedDatabase: undefined,
  });
  assert.equal(health[name]?.definitionCanonical, true);
  assert.equal(
    health[name]?.releaseEnvironment?.DATABASE_URL,
    context.issuedDatabase?.DATABASE_URL,
  );
  assert.equal((await stat(path.join(root, 'pm2', 'dump.pm2.bak'))).mode & 0o777, 0o600);
  requireExitZero(
    await isolatedPm2(root).run(['restart', name, '--update-env'], {
      OPERATOR_ONLY: 'caller-only',
    }),
    'inject undeclared environment control',
  );
  const evidence = ProcessActivationEvidenceSchema.parse({
    ...restored,
    schemaVersion: 1,
    planDigest: 'c'.repeat(64),
    targetBindingStrategy: 'disruptive',
    selectedProcesses: [name],
    bindings: {
      [name]: {
        ...bindings[name],
        runtimeGeneration: before.runtimeGeneration,
        releaseEnvironment: before.releaseEnvironment,
      },
    },
    before: started.after,
    activatedAt: new Date().toISOString(),
  });
  assert.deepEqual(
    await supervisor.observeUndeclaredEnvironment?.(next, {
      evidence,
      privateEnvironmentNames: Object.keys(later),
    }),
    { [name]: ['OPERATOR_ONLY'] },
  );
  const stable = await supervisor.inspect(next);
  for (const kind of ['mode0644', 'directory', 'missing', 'reserved']) {
    if (kind === 'mode0644') await chmod(environmentFile, 0o644);
    else if (kind === 'reserved')
      await writeFile(environmentFile, 'DEVKIT_APPLICATION_ACTIVATION_CONTEXT={}\n', {
        mode: 0o600,
      });
    else {
      await rm(environmentFile);
      if (kind === 'directory') await mkdir(environmentFile);
    }
    await assert.rejects(
      () => readPrivateRuntimeEnvironment(environmentFile),
      kind === 'mode0644'
        ? /0600/
        : kind === 'directory'
          ? /not a file/
          : kind === 'reserved'
            ? /reserves: DEVKIT_APPLICATION_ACTIVATION_CONTEXT/
            : /ENOENT/,
    );
    const current = await supervisor.inspect(next);
    assert.equal(current[name]?.pid, stable[name]?.pid);
    if (kind === 'directory') await rm(environmentFile, { recursive: true });
    if (kind === 'mode0644') await chmod(environmentFile, 0o600);
    await privateFile();
  }
  await assertStoppedPrivateRuntimeRefused({
    root,
    binary,
    name,
    supervisor,
    context: next,
    ownContext: context,
    activation,
  });
  console.log(
    'packed PM2 private runtime verified: compiled child, frozen snapshot, binding precedence, retained generation, no ambient, no evidence values, one reader of the private file, stopped policy refused at admission and at activation with untracked live holder preserved, a stopped candidate retired by its own release',
  );
} catch (error) {
  failures.push(error);
}
const stopped = await isolatedPm2(root).run(['kill']);
if (stopped.exitCode !== 0) failures.push(new Error('Isolated PM2 cleanup refused'));
if (failures.length)
  throw new AggregateError(failures, 'Packed PM2 private runtime controls failed');
