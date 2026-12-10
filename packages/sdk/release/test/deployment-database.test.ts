import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import { collectProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { ReleaseEphemeralDatabaseContext } from '../src/contract/database-adapters.ts';
import { getReleaseProcessBindingEnvironment } from '../src/contract/environment.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import {
  collectDeploymentDatabaseDebt,
  deploymentDatabaseDebts,
  describeDeploymentDatabase,
  issueDeploymentDatabase,
  releaseDeploymentDatabase,
} from '../src/deployment/database.ts';
import {
  deploymentDatabaseRegistryFile,
  readDeploymentDatabases,
  replaceEntry,
} from '../src/deployment/database-registry.ts';
import { expirePreviewReservations } from '../src/deployment/preview-reservation-expiry.ts';
import { resolveNodeBinding } from '../src/engine/node-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-deployment-database-');
  return root;
}

const identity = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'preview-run-3',
});

const WORKER = path.join(import.meta.dir, 'fixtures/deployment-database-worker.ts');

/**
 * What a worker printed, read as a shape rather than asserted into one: the
 * point of these tests is which outcome each process reached, so the reading of
 * it is part of the assertion.
 */
const WorkerOutcomeSchema = z.union([
  z.strictObject({
    status: z.literal('issued'),
    environment: z.record(z.string(), z.string()),
  }),
  z.strictObject({ status: z.literal('not-declared') }),
  z.strictObject({
    status: z.literal('refused'),
    reason: z.string(),
    detail: z.string(),
  }),
  z.strictObject({ status: z.literal('released') }),
  z.strictObject({ status: z.literal('not-issued') }),
  z.strictObject({ status: z.literal('owed'), reason: z.string(), detail: z.string() }),
]);
type WorkerOutcome = z.infer<typeof WorkerOutcomeSchema>;

interface WorkerRun {
  outcome: WorkerOutcome;
  exitCode: number;
}

/** Start one real process against the node state, and read what it decided. */
async function worker(input: {
  mode: 'issue' | 'issue-forever' | 'release';
  stateRoot: string;
  identityFile: string;
  markerFile: string;
  pauseMs?: number;
}): Promise<Bun.Subprocess<'ignore', 'pipe', 'inherit'>> {
  return spawnUnderTest(
    [
      'bun',
      WORKER,
      input.mode,
      input.stateRoot,
      input.identityFile,
      input.markerFile,
      String(input.pauseMs ?? 150),
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' },
  );
}

async function finished(
  child: Bun.Subprocess<'ignore', 'pipe', 'inherit'>,
): Promise<WorkerRun> {
  const { exitCode, stdout: text } = await collectProcess(child);
  return { exitCode, outcome: WorkerOutcomeSchema.parse(JSON.parse(text.trim())) };
}

async function markers(markerFile: string, what: string): Promise<number> {
  const text = await readFile(markerFile, 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line.startsWith(`${what} `)).length;
}

async function identityFile(root: string): Promise<string> {
  const file = path.join(root, 'identity.json');
  await writeFile(file, JSON.stringify(identity));
  return file;
}

/**
 * The last thing three placements of one project still shared.
 *
 * Port, runtime root and state root were separated, and the database was not —
 * so a gate run that writes wrote into live data, and a preview that migrated
 * migrated the live schema. Nothing crashed: everything else had been
 * separated, which is exactly why the one remaining collision did not look like
 * one. It showed up in the data.
 */
describe('an ephemeral deployment gets a database of its own', () => {
  test('the node records what it issued, and gives it back', async () => {
    const root = await stateRoot();
    const dropped: string[] = [];

    const issued = await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision(context) {
        return { DATABASE_URL: `postgres:///preview_${context.identity.environment}` };
      },
    });

    expect(issued).toMatchObject({ status: 'issued' });
    if (issued.status !== 'issued') throw new Error('unreachable');
    expect(issued.environment.DATABASE_URL).toContain('preview-run-3');
    expect((await readDeploymentDatabases(root)).entries).toMatchObject([
      { state: 'issued', holder: null },
    ]);
    expect(describeDeploymentDatabase(issued)).toContain('DATABASE_URL');

    expect(
      await releaseDeploymentDatabase({
        stateRoot: root,
        identity,
        async release(context) {
          dropped.push(context.identity.environment);
        },
      }),
    ).toEqual({ status: 'released' });
    expect(dropped).toEqual(['preview-run-3']);
    expect((await readDeploymentDatabases(root)).entries).toEqual([]);
    /* Idempotent: a database dropped twice is dropped once. */
    expect(await releaseDeploymentDatabase({ stateRoot: root, identity })).toEqual({
      status: 'not-issued',
    });
    expect(dropped).toEqual(['preview-run-3']);
  });

  /**
   * Asking twice is asking once, and it is the node that guarantees it.
   *
   * The capability could be idempotent, and a contract could ask consumers to
   * make it so — but the node writes down what it issued, so the second ask is
   * answered from the record and the capability is never reached.
   */
  test('a deployment that already holds one is handed the same values', async () => {
    const root = await stateRoot();
    let provisions = 0;
    const provision = async (): Promise<Record<string, string>> => {
      provisions += 1;
      return { DATABASE_URL: `postgres:///preview_${provisions}` };
    };

    const first = await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision,
    });
    const second = await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision,
    });

    expect(provisions).toBe(1);
    expect(second).toEqual(first);
    expect((await readDeploymentDatabases(root)).entries).toHaveLength(1);
  });

  /**
   * The order the leak depends on: forgetting the row before the database is
   * gone leaves one nobody will ever collect, which is the failure this exists
   * to prevent rather than a tidier way to fail.
   */
  test('a drop that fails keeps the record, so the database is still owed', async () => {
    const root = await stateRoot();
    await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview' };
      },
    });

    await expect(
      releaseDeploymentDatabase({
        stateRoot: root,
        identity,
        async release() {
          throw new Error('the engine refused to drop it');
        },
      }),
    ).rejects.toThrow('the engine refused to drop it');
    const registry = await readDeploymentDatabases(root);
    expect(registry.entries).toMatchObject([{ state: 'release-failed', holder: null }]);
    expect(await deploymentDatabaseDebts({ registry })).toMatchObject([
      { reason: 'release-failed' },
    ]);
  });

  /**
   * A sweep with no way to drop a database used to erase the record of one it
   * had not dropped, which is how a leak becomes invisible: the port came back,
   * the row went away, and the database stayed.
   */
  test('a caller that cannot drop it does not get to forget it either', async () => {
    const root = await stateRoot();
    await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview' };
      },
    });

    const outcome = await releaseDeploymentDatabase({ stateRoot: root, identity });
    expect(outcome).toMatchObject({
      status: 'owed',
      reason: 'database-release-uncapable',
    });
    expect((await readDeploymentDatabases(root)).entries).toMatchObject([
      { state: 'release-failed' },
    ]);

    /* And the debt is collected by the run that does hold the capability. */
    const dropped: string[] = [];
    expect(
      await collectDeploymentDatabaseDebt({
        stateRoot: root,
        projectId: 'shop',
        async release(context) {
          dropped.push(context.identity.environment);
        },
      }),
    ).toMatchObject({ collected: [identity], owed: [] });
    expect(dropped).toEqual(['preview-run-3']);
    expect((await readDeploymentDatabases(root)).entries).toEqual([]);
  });

  test('a debt belonging to another project is not collected on its behalf', async () => {
    const root = await stateRoot();
    await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview' };
      },
    });
    await releaseDeploymentDatabase({ stateRoot: root, identity });

    expect(
      await collectDeploymentDatabaseDebt({
        stateRoot: root,
        projectId: 'another-project',
        async release() {
          throw new Error('a capability is never aimed at a foreign database');
        },
      }),
    ).toEqual({ collected: [], owed: [] });
    expect((await readDeploymentDatabases(root)).entries).toHaveLength(1);
  });

  test('issuing over an uncollected debt is refused rather than stacked', async () => {
    const root = await stateRoot();
    await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview' };
      },
    });
    await releaseDeploymentDatabase({ stateRoot: root, identity });

    const outcome = await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        throw new Error('a deployment that owes one is not given another');
      },
    });
    expect(outcome).toMatchObject({
      status: 'refused',
      reason: 'database-release-debt',
    });
  });

  test('a value nobody declared is refused, and the attempt is not forgotten', async () => {
    const root = await stateRoot();

    const outcome = await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview', SHADOW_URL: 'postgres:///shadow' };
      },
    });

    expect(outcome).toMatchObject({
      status: 'refused',
      reason: 'database-name-undeclared',
    });
    expect(describeDeploymentDatabase(outcome)).toContain('SHADOW_URL');
    /*
     * The capability ran, so something may exist under that identity. The row
     * stays unsettled and says why: erasing it here is the leak this registry
     * is for.
     */
    expect((await readDeploymentDatabases(root)).entries).toMatchObject([
      { state: 'release-failed' },
    ]);
  });

  test('a damaged registry refuses rather than forgetting what it owes', async () => {
    const root = await stateRoot();
    await writeFile(deploymentDatabaseRegistryFile(root), '{ not json\n');

    await expect(readDeploymentDatabases(root)).rejects.toThrow(
      /deployment-database-registry-corrupt/,
    );
  });

  test('a project that declares none keeps the database it was pointed at', async () => {
    const root = await stateRoot();

    expect(
      await issueDeploymentDatabase({
        stateRoot: root,
        identity,
        environmentNames: [],
        async provision() {
          throw new Error('a project that declares no name is never asked');
        },
      }),
    ).toEqual({ status: 'not-declared' });
  });
});

/**
 * Two processes, because two promises are not two writers.
 *
 * The lock is between processes and the reclaim is decided by a pid's
 * liveness, so a race staged inside one event loop exercises neither. These
 * start real processes and count what the consumer's capability was actually
 * asked to do.
 */
describe('two runs of one deployment cannot create or drop two databases', () => {
  test('five processes issuing at once produce one database and one record', async () => {
    const root = await stateRoot();
    const marker = path.join(root, 'markers.log');
    const file = await identityFile(root);

    const children = await Promise.all(
      Array.from({ length: 5 }, () =>
        worker({
          mode: 'issue',
          stateRoot: root,
          identityFile: file,
          markerFile: marker,
        }),
      ),
    );
    const runs = await Promise.all(children.map(finished));

    expect(await markers(marker, 'provision')).toBe(1);
    const registry = await readDeploymentDatabases(root);
    expect(registry.entries).toMatchObject([{ state: 'issued', holder: null }]);

    const issued = runs
      .map((run) => run.outcome)
      .filter((outcome) => outcome.status === 'issued');
    expect(issued.length).toBeGreaterThan(0);
    /* Everyone who was given values was given the same ones. */
    for (const outcome of issued) {
      expect(outcome.environment.DATABASE_URL).toBe(
        registry.entries[0]?.environment?.DATABASE_URL,
      );
    }
    /* And nobody was refused for a reason other than somebody else being first. */
    for (const run of runs) {
      if (run.outcome.status !== 'refused') continue;
      expect(run.outcome.reason).toBe('database-provision-in-flight');
    }
  }, 120_000);

  test('three processes dropping at once drop it once', async () => {
    const root = await stateRoot();
    const marker = path.join(root, 'markers.log');
    const file = await identityFile(root);
    await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview' };
      },
    });

    const children = await Promise.all(
      Array.from({ length: 3 }, () =>
        worker({
          mode: 'release',
          stateRoot: root,
          identityFile: file,
          markerFile: marker,
        }),
      ),
    );
    const runs = await Promise.all(children.map(finished));

    expect(await markers(marker, 'drop')).toBe(1);
    expect((await readDeploymentDatabases(root)).entries).toEqual([]);
    expect(runs.filter((run) => run.outcome.status === 'released')).toHaveLength(1);
  }, 120_000);

  /**
   * The state a registry without intents cannot describe.
   *
   * Killed between deciding and finishing, the old registry held either a row
   * that meant "issued" for a database that might not exist, or no row at all
   * for one that might. Here the row says what was being attempted and by whom,
   * the debt is visible once that process is gone, and the next run adopts it
   * instead of creating a second.
   */
  test('a process killed mid-creation leaves an intent the next run can see', async () => {
    const root = await stateRoot();
    const marker = path.join(root, 'markers.log');
    const file = await identityFile(root);

    const child = await worker({
      mode: 'issue-forever',
      stateRoot: root,
      identityFile: file,
      markerFile: marker,
    });
    /* Wait for the capability to be inside its call, not merely started. */
    await until(
      async () => (await markers(marker, 'provision')) > 0,
      10_000,
      'the capability is inside its provision call',
    );
    child.kill('SIGKILL');
    await child.exited;

    const registry = await readDeploymentDatabases(root);
    expect(registry.entries).toMatchObject([
      { state: 'provisioning', holder: { pid: child.pid } },
    ]);
    expect(await deploymentDatabaseDebts({ registry })).toMatchObject([
      { reason: 'intent-abandoned', state: 'provisioning' },
    ]);

    /* The next run takes the abandoned intent over rather than adding a second. */
    const issued = await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview_adopted' };
      },
    });
    expect(issued).toMatchObject({ status: 'refused', reason: 'database-release-debt' });
    expect((await readDeploymentDatabases(root)).entries).toMatchObject([
      { state: 'release-failed' },
    ]);
  }, 120_000);
});

/**
 * The whole point of separating it: what a preview reaches must not be what
 * production reaches, and the value has to arrive in the process rather than in
 * a registry entry nobody reads.
 */
describe('the issued database reaches the process and is taken back with the port', () => {
  test('a preview binding fills the declared name; production keeps its own', async () => {
    const fixture = await createReleaseFixture();
    const node = path.join(fixture.root, 'database-node');
    const declared = fixture.options.project.database;
    if (!declared) throw new Error('the fixture declares a database');
    const project = boundReleaseProject({
      ...fixture.options.project,
      runtimeRoot: undefined,
      environmentNames: { required: [], ports: [], database: ['DATABASE_URL'] },
      database: {
        ...declared,
        ephemeral: {
          async provision(context: ReleaseEphemeralDatabaseContext) {
            return { DATABASE_URL: `postgres:///p_${context.identity.environment}` };
          },
          async release() {},
        },
      },
    });

    const preview = await resolveNodeBinding({
      placements: [],
      project: {
        ...project,
        deployment: {
          deploymentId: 'primary',
          environment: 'preview-run-4',
          profile: 'preview',
          ttlMs: 1_000,
        },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
      nodeRuntimeBase: path.join(fixture.root, 'previews'),
    });
    expect(preview.database.DATABASE_URL).toContain('preview-run-4');

    /* A persistent deployment is never given one: taking away the database it
     * was pointed at would be this mechanism doing the damage it prevents. */
    const production = await resolveNodeBinding({
      placements: [],
      project: {
        ...project,
        deployment: { deploymentId: 'primary', environment: 'production' },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
      nodeRuntimeBase: path.join(fixture.root, 'deployments'),
    });
    expect(production.database).toEqual({});

    /* And the value reaches the process, under the name the repository declared. */
    const environment = getReleaseProcessBindingEnvironment(
      { ...project, runtimeRoot: preview.runtimeRoot },
      'fixture-api',
      {
        sha: fixture.sha,
        releaseRoot: path.join(preview.runtimeRoot, 'releases', fixture.sha),
        stateRoot: path.join(preview.runtimeRoot, 'state'),
        issuedDatabase: preview.database,
      },
    );
    expect(environment.DATABASE_URL).toBe(preview.database.DATABASE_URL);
  }, 120_000);

  test('expiry takes the database back at the same moment as the port', async () => {
    const root = await stateRoot();
    const dropped: string[] = [];
    await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview' };
      },
    });
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      profile: 'preview',
      ttlMs: 1_000,
    });

    const expiry = await expirePreviewReservations({
      stateRoot: root,
      projectId: 'shop',
      registered: [],
      now: () => new Date(Date.now() + 120_000),
      releaseDatabase: {
        projectId: 'shop',
        async release(context) {
          dropped.push(context.identity.environment);
        },
      },
    });

    expect(expiry.reclaimed).toHaveLength(1);
    expect(expiry.owed).toEqual([]);
    expect(dropped).toEqual(['preview-run-3']);
    expect((await readDeploymentDatabases(root)).entries).toEqual([]);
  });

  test('a sweep holding no capability reports the debt instead of erasing it', async () => {
    const root = await stateRoot();
    await issueDeploymentDatabase({
      stateRoot: root,
      identity,
      environmentNames: ['DATABASE_URL'],
      async provision() {
        return { DATABASE_URL: 'postgres:///preview' };
      },
    });
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      profile: 'preview',
      ttlMs: 1_000,
    });

    const expiry = await expirePreviewReservations({
      stateRoot: root,
      projectId: 'shop',
      registered: [],
      now: () => new Date(Date.now() + 120_000),
    });

    expect(expiry.reclaimed).toHaveLength(1);
    expect(expiry.owed).toMatchObject([{ reason: 'release-failed' }]);
    expect((await readDeploymentDatabases(root)).entries).toHaveLength(1);
  });
});

test('native collector and direct release preserve unknown holders; proven dead owners are collectible', async () => {
  const native = await observeProcessInstance(process.pid);
  if (native.state !== 'observed') throw new Error('native lifetime unavailable');
  for (const lifetime of [
    null,
    { ...native.instance, namespace: 'foreign' },
    native.instance,
  ]) {
    const root = await stateRoot();
    const stamp = new Date().toISOString();
    await replaceEntry(root, await readDeploymentDatabases(root), identity, {
      identity,
      environmentNames: ['DATABASE_URL'],
      state: 'provisioning',
      holder: { pid: 2147483647, claim: crypto.randomUUID(), process: lifetime },
      issuedAt: stamp,
      updatedAt: stamp,
    });
    let drops = 0;
    const release = async () => {
      drops += 1;
    };
    const collected = await collectDeploymentDatabaseDebt({
      stateRoot: root,
      projectId: identity.projectId,
      release,
    });
    if (lifetime === native.instance) {
      expect(collected.collected).toEqual([identity]);
      expect(drops).toBe(1);
      expect((await readDeploymentDatabases(root)).entries).toEqual([]);
      await replaceEntry(root, await readDeploymentDatabases(root), identity, {
        identity,
        environmentNames: ['DATABASE_URL'],
        state: 'provisioning',
        holder: { pid: 2147483647, claim: crypto.randomUUID(), process: lifetime },
        issuedAt: stamp,
        updatedAt: stamp,
      });
      expect(
        await releaseDeploymentDatabase({ stateRoot: root, identity, release }),
      ).toEqual({ status: 'released' });
      expect(drops).toBe(2);
    } else {
      expect(collected).toEqual({ collected: [], owed: [] });
      expect(
        await releaseDeploymentDatabase({ stateRoot: root, identity, release }),
      ).toMatchObject({ status: 'owed', reason: 'database-provision-in-flight' });
      expect(drops).toBe(0);
      expect((await readDeploymentDatabases(root)).entries).toHaveLength(1);
      expect(
        (
          await collectDeploymentDatabaseDebt({
            stateRoot: root,
            projectId: identity.projectId,
            release,
            probeOwner: probeWhere(() => false),
          })
        ).collected,
      ).toEqual([identity]);
      expect(drops).toBe(1);
    }
  }
});
