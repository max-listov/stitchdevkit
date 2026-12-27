import { appendFile, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import type { ReleaseProcessSupervisor } from '../../src/contract/adapters.ts';
import type { ReleaseDatabaseCapability } from '../../src/contract/database-adapters.ts';
import { DatabaseMaintenanceOperatorValidationSchema } from '../../src/deployment/database-maintenance-recovery-contract.ts';
import { createJsonProbe } from '../../src/probes/http.ts';
import { ProcessActivationFailure } from '../../src/process/process-activation.ts';
import { runReleaseEngineCli } from '../../src/runner/runner.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import {
  MaintenanceFixtureConfigurationSchema,
  MaintenanceFixtureStateSchema,
} from './maintenance-verification-config.ts';

const configPath = Bun.env.DEVKIT_FIXTURE_CONFIG;
if (!configPath) throw new Error('Fixture configuration is required');
const config = MaintenanceFixtureConfigurationSchema.parse(
  JSON.parse(await readFile(configPath, 'utf8')),
);
const state = async () =>
  MaintenanceFixtureStateSchema.parse(
    JSON.parse(await readFile(config.stateFile, 'utf8')),
  );
const save = async (value: Awaited<ReturnType<typeof state>>) =>
  writeFileAtomic(config.stateFile, JSON.stringify(value), {
    mode: 0o600,
    durability: 'none',
  });
const event = async (name: string) => appendFile(config.eventsFile, `${name}\n`);
const processName = config.process.name;
let recoveryEnters = 0;
const migrated = async () => (await state()).migrations > 0;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const current = await state();
    const local = new URL(request.url).pathname === '/local';
    const status = local
      ? config.fault === 'local'
        ? 503
        : 200
      : current.surface === 'active' ||
          config.fault === 'public' ||
          config.fault === 'recovery-close' ||
          (config.fault === 'fresh-public' && process.argv[2] === 'verify-evidence')
        ? 503
        : 200;
    await event(`${local ? 'local' : 'public'}:${current.surface}:${status}`);
    return Response.json(
      {
        status: 'ready',
        release:
          (local && config.fault === 'sha') ||
          (!local && config.fault === 'public-identity')
            ? 'f'.repeat(40)
            : (current.snapshots[processName]?.releaseSha ?? config.sha),
      },
      { status },
    );
  },
});
const supervisor: ReleaseProcessSupervisor = {
  id: 'maintenance-fixture-supervisor',
  async inspect() {
    return (await state()).snapshots;
  },
  async plan() {
    return { [processName]: { action: 'reconcile', reason: 'target-binding-change' } };
  },
  async activate(_context, input) {
    if (config.fault === 'before-start')
      throw new ProcessActivationFailure('Fixture refused before candidate start', {
        actions: input.actions,
        after: (await state()).snapshots,
        observation: 'complete',
        progress: {
          predecessorStop: 'not-attempted',
          candidateStart: 'not-attempted',
          currentSwitch: 'not-attempted',
          activationCompleted: false,
        },
        operations: [],
      });
    const binding = input.bindings[processName];
    if (!binding) throw new Error('Fixture process binding is missing');
    const after = {
      [processName]: {
        pid: process.pid,
        restartCount: 0,
        startedAt: 1,
        startTime: {
          status: 'known',
          value: 1,
          domain: 'unix-epoch',
          unit: 'milliseconds',
        },
        status: 'online',
        cwd: binding.releaseRoot,
        executable: path.join(binding.releaseRoot, 'build-output'),
        releaseSha: binding.sha,
        releaseRoot: binding.releaseRoot,
        definitionCanonical: true,
        ...(binding.releaseEnvironment
          ? { releaseEnvironment: binding.releaseEnvironment }
          : {}),
        ...(binding.runtimeGeneration
          ? { runtimeGeneration: binding.runtimeGeneration }
          : {}),
        ...(binding.supervisorDefinitionSha256
          ? { supervisorDefinitionSha256: binding.supervisorDefinitionSha256 }
          : {}),
      },
    };
    const current = await state();
    await save(
      MaintenanceFixtureStateSchema.parse({
        ...current,
        processes: { [processName]: 'running' },
        snapshots: after,
      }),
    );
    if (config.fault === 'output')
      await appendFile(path.join(binding.releaseRoot, 'build-output'), 'changed');
    if (!input.sameRelease) await input.switchCurrent();
    await event('activate');
    return {
      actions: { [processName]: 'reconcile' },
      after: (await state()).snapshots,
      observation: 'complete',
    };
  },
  async assertHealthy() {
    if ((await state()).processes[processName] !== 'running')
      throw new Error('Fixture runtime is stopped');
    await event('healthy');
  },
};
const migration = [
  `const stateFile = ${JSON.stringify(config.stateFile)};`,
  `const databaseFile = ${JSON.stringify(config.databaseFile)};`,
  'const current = JSON.parse(await Bun.file(stateFile).text());',
  'if (current.migrations > 0) process.exit(0);',
  `if(current.surface !== 'active' || current.processes[${JSON.stringify(processName)}] !== 'stopped') throw new Error('writers must be quiesced');`,
  ...(config.fault === 'command-refusal'
    ? ["throw new Error('migration command refused before database effects');"]
    : []),
  ...(config.fault === 'partial-mutation'
    ? [
        "const partial = JSON.parse(await Bun.file(databaseFile).text()); partial.value = 'changed without completing a migration';",
        'await Bun.write(databaseFile, JSON.stringify(partial));',
        "throw new Error('migration command failed after a partial data mutation');",
      ]
    : []),
  "const data = JSON.parse(await Bun.file(databaseFile).text()); data.schema = 'new';",
  'await Bun.write(databaseFile, JSON.stringify(data)); current.migrations += 1;',
  'await Bun.write(stateFile, JSON.stringify(current));',
].join('\n');
const database: ReleaseDatabaseCapability = {
  adapter: {
    id: 'maintenance-fixture-database',
    safetyPolicy: () => ({
      migrationsRoot: 'migrations',
      migrationFile: 'migration.sql',
      unsafeSqlPattern: 'DROP COLUMN',
      reviewedMigrations: ['001_contract'],
    }),
    async inspect(context) {
      // Each retained release inspects its own migration inventory. The failed candidate's
      // new migration is not part of the serving predecessor that recovery verifies.
      const inspectedSha = path.basename(context.releaseRoot);
      const predecessorInventory =
        /^[0-9a-f]{40}$/.test(inspectedSha) && inspectedSha !== config.sha;
      return predecessorInventory || ((await migrated()) && config.fault !== 'pending')
        ? { ready: true, pending: [], details: 'ready' }
        : { ready: false, pending: ['001_contract'], details: 'pending' };
    },
    async assertSafe(_context, inspection) {
      return inspection.pending.map((migrationName) => ({
        migration: migrationName,
        basis: 'compatibility-verdict',
        reason: 'Contracted schema requires maintenance',
        compatibility: 'maintenance-required',
        sha256: 'a'.repeat(64),
      }));
    },
  },
  migrate: { executable: 'bun', args: ['-e', migration] },
  maintenance: {
    id: 'maintenance-fixture',
    processes: [processName],
    async inspect() {
      const current = await state();
      return {
        surface: current.surface,
        processes: current.processes,
        details: 'fixture observed state',
      };
    },
    async enter() {
      await event('enter');
      if (config.fault === 'recovery-close' && ++recoveryEnters > 1)
        throw new Error('maintenance reclose failed');
      await save({ ...(await state()), surface: 'active' });
    },
    async quiesce() {
      await event('quiesce');
      await save({ ...(await state()), processes: { [processName]: 'stopped' } });
    },
    async backup(context) {
      const directory = path.join(config.runtimeRoot, 'backup');
      await mkdir(directory, { recursive: true });
      const id = path.join(directory, `${context.sha}.json`);
      const bytes = await readFile(config.databaseFile);
      await writeFile(id, bytes);
      await event('backup');
      return { id, digest: canonicalDigest(JSON.parse(bytes.toString())) };
    },
    async verifyBackup(_context, backup) {
      const restored = `${backup.id}.restored`;
      await copyFile(backup.id, restored);
      const bytes = await readFile(restored);
      /* As a consumer's migration guard refuses after the backup and before any SQL. */
      if (config.fault === 'pre-mutation') throw new Error('migration guard refused');
      if (
        config.fault === 'backup' ||
        canonicalDigest(JSON.parse(bytes.toString())) !== backup.digest ||
        !bytes.equals(await readFile(config.databaseFile))
      )
        throw new Error('Restored backup differs');
      await event('restore-verified');
    },
    async verifyUnchanged(_context, backup) {
      const stored: unknown = JSON.parse(await readFile(backup.id, 'utf8'));
      if (canonicalDigest(stored) !== backup.digest)
        throw new Error('Retained backup differs');
      await event('unchanged-validation');
      if (
        config.fault === 'unchanged-drift' &&
        (await readFile(config.eventsFile, 'utf8'))
          .split('\n')
          .filter((line) => line === 'unchanged-validation').length > 1
      )
        await writeFile(
          config.databaseFile,
          JSON.stringify({ schema: 'old', value: 'changed during validation' }),
        );
      return {
        backup,
        snapshotDigest: canonicalDigest(stored),
        databaseDigest: canonicalDigest(
          JSON.parse(await readFile(config.databaseFile, 'utf8')),
        ),
      };
    },
    async verifyOperatorRecovery(context, input) {
      const receipt = z
        .strictObject({
          operationId: z.uuid(),
          failedSha: z.string(),
          servingSha: z.string(),
          maintenanceDigest: z.string(),
          manifestDigest: z.string(),
          status: z.literal('predecessor-restored'),
          authorization: z.literal('owner-authorized'),
          finishedAt: z.iso.datetime(),
        })
        .parse(input.operatorReceipt.value);
      if (
        receipt.failedSha !== context.sha ||
        receipt.servingSha !== input.source.servingSha ||
        receipt.maintenanceDigest !== input.source.maintenanceDigest ||
        receipt.manifestDigest !== input.backup.digest
      )
        throw new Error('Operator receipt identifies another original failure');
      await event('operator-proof');
      if (config.fault === 'operator-drift')
        await writeFile(
          path.join(context.stateRoot, input.operatorReceipt.relativePath),
          '{}',
        );
      return DatabaseMaintenanceOperatorValidationSchema.parse({
        backup: input.backup,
        sourceDigest:
          config.fault === 'operator-source'
            ? 'f'.repeat(64)
            : canonicalDigest(input.source),
        operatorReceipt: {
          relativePath: input.operatorReceipt.relativePath,
          digest: input.operatorReceipt.digest,
        },
        operationId: receipt.operationId,
        restoredAt: receipt.finishedAt,
        approval: 'owner-authorized-external-recovery',
        databaseEquality: 'not-established',
      });
    },
    async verifyRecovery(_context, backup) {
      await event(`recovery-validation-start:${new Date().toISOString()}`);
      // sleeps: a recovery validation that takes time, so its start and end differ.
      await Bun.sleep(10);
      if (config.fault === 'no-recovery')
        throw new Error('Recovery capability is unavailable');
      const stored: unknown = JSON.parse(await readFile(backup.id, 'utf8'));
      if (config.fault === 'recovery-backup' || canonicalDigest(stored) !== backup.digest)
        throw new Error('Retained backup differs');
      const target: unknown = JSON.parse(await readFile(config.databaseFile, 'utf8'));
      if (
        typeof target !== 'object' ||
        target === null ||
        Reflect.get(target, 'schema') !== 'new' ||
        config.fault === 'recovery-schema'
      )
        throw new Error('Actual schema differs');
      await event('recovery-database');
      const calls = (await readFile(config.eventsFile, 'utf8'))
        .split('\n')
        .filter((name) => name === 'recovery-database').length;
      return {
        backup,
        appliedMigrations:
          config.fault === 'recovery-inventory' ? ['foreign'] : ['001_contract'],
        schemaDigest: canonicalDigest(
          config.fault === 'recovery-drift'
            ? { schema: 'new', calls }
            : { schema: 'new' },
        ),
        expectedSchemaDigest: canonicalDigest(
          config.fault === 'recovery-drift'
            ? { schema: 'new', calls }
            : { schema: 'new' },
        ),
      };
    },
    async recoverBeforeMutation(_context, previous) {
      /* As a surface exit that meets a predecessor still starting: processes back, surface not. */
      if (config.fault === 'pre-mutation') {
        await save({ ...(await state()), processes: previous.processes });
        await event('recover-before-mutation-refused');
        throw new Error('surface still answers 502 while the predecessor starts');
      }
      await save({
        ...(await state()),
        surface: previous.surface,
        processes: previous.processes,
      });
      await event('recover-before-mutation');
    },
    async exit() {
      await event('exit-attempt');
      if (config.fault === 'exit') throw new Error('Fixture exit failed');
      await save({ ...(await state()), surface: 'inactive' });
      await event('exit');
    },
  },
};
if (config.fault === 'no-recovery' && database.maintenance)
  delete database.maintenance.verifyRecovery;
if (config.fault === 'no-unchanged' && database.maintenance)
  delete database.maintenance.verifyUnchanged;
if (config.fault === 'no-operator' && database.maintenance)
  delete database.maintenance.verifyOperatorRecovery;

const local = createJsonProbe({
  id: 'local',
  url: new URL('/local', server.url).href,
  expectedStatus: 200,
  releasePath: 'release',
  equals: { status: 'ready' },
  phase: 'post-activation',
});
const publicProbe = createJsonProbe({
  id: 'public',
  dependsOn: ['local'],
  url: new URL('/public', server.url).href,
  expectedStatus: 200,
  releasePath: 'release',
  equals: { status: 'ready' },
  phase: 'public',
});
const project = boundReleaseProject({
  id: 'maintenance-fixture',
  branch: 'main',
  sshHost: 'fixture',
  githubWorkflow: 'fixture.yml',
  repositoryRoot: config.repositoryRoot,
  runtimeRoot: config.runtimeRoot,
  environmentFile: config.environmentFile,
  environmentLink: '.env',
  verificationReportFile: 'runtime/verification.json',
  attemptReportFile: 'runtime/attempt.json',
  bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
  stateDirectories: ['data', 'logs', 'runtime', 'build-cache'],
  retainedReleases: 2,
  lockWaitSeconds: 30,
  candidate: { ttlSeconds: 3600, identityFiles: ['package.json', 'bun.lock'] },
  runtime: {
    id: 'fixture-runtime',
    inspect: async () => ({
      name: 'bun',
      version: Bun.version,
      lockfileSha256: '0'.repeat(64),
    }),
    assertCurrent: async () => ({
      name: 'bun',
      version: Bun.version,
      lockfileSha256: '0'.repeat(64),
    }),
  },
  processSupervisor: supervisor,
  commands: {
    gates: { executable: 'true', args: [] },
    install: { executable: 'true', args: [] },
    build: { executable: 'sh', args: ['-c', 'printf built > build-output'] },
  },
  componentCommands: {
    gates: {
      'fixture-gate': {
        executable: 'true',
        args: [],
        phase: 'validate',
        dependsOn: [],
      },
    },
    builds: {
      'fixture-build': { executable: 'sh', args: ['-c', 'printf built > build-output'] },
    },
  },
  hostRequirements: [
    {
      id: 'release-root-exists',
      requirement: 'required',
      remediation: 'the release root a command runs in must exist',
      async check(context) {
        await stat(context.releaseRoot);
      },
    },
  ],
  processes: [config.process],
  database,
  probes: [local, publicProbe],
  runtimeErrorSignals: { errorLog: ['\\bReferenceError\\b'], combinedLog: [] },
  recovery: {
    verificationFailure: {
      withoutDatabaseChanges: 'rollback',
      withDatabaseChanges: 'manual',
    },
  },
});
try {
  const args = process.argv.slice(2);
  await runReleaseEngineCli(project, config.publisherRoot, args);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  server.stop(true);
}
