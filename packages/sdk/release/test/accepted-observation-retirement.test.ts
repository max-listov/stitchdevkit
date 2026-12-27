import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDeploymentRetireCli } from '../src/deployment/retire-cli.ts';
import { readDeploymentRetirement } from '../src/deployment/retirement.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { runObservationJournalResealCli } from '../src/node/observation/journal-reseal-cli.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/register-source.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { digest } from '../src/node/observation/release-identity.ts';
import { readState } from '../src/node/observation/release-state.ts';
import { retireNodeReleaseObservationSource } from '../src/node/observation/source-retirement.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';

const tempRoot = temporaryRoots();

async function fixture() {
  const root = await tempRoot('accepted-observation-');
  const stateRoot = path.join(root, 'node-state');
  const observationStateRoot = path.join(stateRoot, 'node-release-observation');
  const catalogFile = path.join(stateRoot, 'catalog.json');
  const profileFile = path.join(root, 'profile.json');
  await mkdir(stateRoot);
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'test',
      stateRoot,
    }),
  );
  const emptyCatalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 0,
    deployments: [],
  });
  await writeFile(catalogFile, JSON.stringify(emptyCatalog));
  const exporter = createNodeReleaseObservationExporter({
    stateRoot: observationStateRoot,
    catalogFile,
  });
  const event = (projectId: string, suffix: string) =>
    ReleaseLifecycleEventSchema.parse({
      eventId: `release-lifecycle-${suffix.repeat(64)}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: '2026-09-03T00:00:00.000Z',
      observation: {
        schemaVersion: 1,
        projectId,
        deploymentId: 'primary',
        environment: 'production',
      },
      invocationId: '10000000-0000-4000-8000-000000000001',
      attemptId: null,
      sha: 'a'.repeat(40),
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'operator',
        state: 'running',
        operatorStage: 'repository',
        productionStage: null,
        transitionOrdinal: 1,
        evidence: { kind: 'result', path: null },
        logArtifact: null,
      },
    });
  const addEvent = async (projectId: string, suffix: string) => {
    const record = event(projectId, suffix);
    const runtimeRoot = path.join(root, projectId);
    await mkdir(runtimeRoot);
    await appendObservationEvent(runtimeRoot, record);
    await registerNodeReleaseObservationSource({
      stateRoot: observationStateRoot,
      identity: record.observation,
      runtimeRoot,
    });
    await exporter.reconcile();
    return record;
  };
  const before = await addEvent('before', '1');
  const first = await exporter.read();
  if (first.status !== 'ok' || !first.nextCursor) throw new Error('Before event missing');
  const identity = { ...before.observation, projectId: 'accepted-attempt' };
  const runtimeRoot = path.join(root, 'removed-runtime');
  const accept = () =>
    registerNodeReleaseObservationSource({
      stateRoot: observationStateRoot,
      identity,
      runtimeRoot,
    });
  await accept();
  await exporter.reconcile();
  const failed = await exporter.read({ after: first.nextCursor });
  if (failed.status !== 'unavailable' || !failed.cursor)
    throw new Error('Barrier missing');
  const after = await addEvent('after', '2');
  const driver = await createInstalledDeploymentRetirementDriver({
    profileFile,
    stateRoot,
    catalogFile,
    capture: async () => {
      throw new Error('An observation-only source owns no supervised targets');
    },
  });
  const retire = () =>
    runDeploymentRetireCli({
      args: [
        '--project',
        identity.projectId,
        '--deployment',
        'primary',
        '--environment',
        'production',
        '--reason',
        'Isolated acceptance ended',
      ],
      stateRoot,
      driver,
      write: () => {},
    });
  return {
    root,
    profileFile,
    stateRoot,
    observationStateRoot,
    catalogFile,
    emptyCatalog,
    exporter,
    before,
    after,
    beforeCursor: first.nextCursor,
    identity,
    runtimeRoot,
    failed,
    accept,
    retire,
    driver,
  };
}

test('explicit installed retirement resolves an accepted first-attempt barrier without losing adjacent events', async () => {
  const f = await fixture();
  const before = (await readState(f.observationStateRoot)).state;
  expect(await f.retire()).toBe(0);
  const receipt = await readDeploymentRetirement(f.stateRoot, f.identity);
  if (!receipt) throw new Error('Retirement receipt missing');
  const resolved = await f.exporter.read({ after: f.beforeCursor, limit: 1 });
  expect(resolved).toMatchObject({
    status: 'resolved-control',
    cursor: f.failed.cursor,
    nextCursor: f.failed.cursor,
    identity: f.identity,
    resolution: { kind: 'deployment-retired', receiptDigest: digest(receipt) },
  });
  expect(await f.exporter.read({ after: f.beforeCursor, limit: 1 })).toEqual(resolved);
  const following = await f.exporter.read({ after: f.failed.cursor, limit: 50 });
  if (following.status !== 'ok') throw new Error('Head is still blocked');
  expect(following.records.map((record) => record.event)).toEqual([f.after]);
  expect(await f.exporter.read({ after: following.nextCursor })).toMatchObject({
    status: 'ok',
    records: [],
  });
  const firstPage = await f.exporter.read({ limit: 50 });
  if (firstPage.status !== 'ok') throw new Error('Before event lost');
  expect(firstPage.records.map((record) => record.event)).toEqual([f.before]);
  await f.exporter.reconcile();
  const state = (await readState(f.observationStateRoot)).state;
  expect(state.records).toEqual(before.records);
  expect(state.sequence).toBe(before.sequence);
  expect(state.duplicates).toBe(before.duplicates);
  expect(await f.retire()).toBe(0);
  expect((await readState(f.observationStateRoot)).state.records).toEqual(before.records);
});

test('source absence and empty inventory leave an accepted barrier unavailable', async () => {
  const f = await fixture();
  /* A first attempt whose root was never made is not called removed: nothing tells it to retire. */
  expect(f.failed).not.toHaveProperty('retireCommand');
  await f.exporter.reconcile();
  expect(await f.exporter.read({ after: f.beforeCursor })).toEqual(f.failed);
  expect(await readDeploymentRetirement(f.stateRoot, f.identity)).toBeNull();
});

test('unregistering membership without a completed owner receipt cannot resolve a barrier', async () => {
  const f = await fixture();
  await f.driver.unregister(f.identity);
  /* The step was taken without the retirement: the refusal stays, and says which command completes it. */
  expect(await f.exporter.read({ after: f.beforeCursor })).toEqual({
    ...f.failed,
    retireCommand: `deployment-retire --project ${f.identity.projectId} --deployment ${f.identity.deploymentId} --environment ${f.identity.environment} --reason retirement-not-completed`,
  });
});

test('a new accepted attempt wins over the completed retirement receipt', async () => {
  const f = await fixture();
  await f.retire();
  await f.accept();
  expect(await f.exporter.read({ after: f.beforeCursor })).toEqual(f.failed);
  await f.exporter.reconcile();
  expect(await f.exporter.read({ after: f.beforeCursor })).toEqual(f.failed);
});

test('source retirement refuses current catalog membership without changing the index', async () => {
  const f = await fixture();
  await writeFile(
    f.catalogFile,
    JSON.stringify({
      ...f.emptyCatalog,
      revision: 1,
      deployments: [
        {
          identity: f.identity,
          runtimeRoot: f.runtimeRoot,
          targets: [],
          routes: [],
          releases: [],
          ownedSystemdTargets: [],
          registeredAt: '2026-09-03T00:00:00.000Z',
        },
      ],
    }),
  );
  const file = path.join(f.observationStateRoot, 'index.json');
  const before = await readFile(file, 'utf8');
  await expect(
    retireNodeReleaseObservationSource({
      catalogFile: f.catalogFile,
      stateRoot: f.observationStateRoot,
      identity: f.identity,
    }),
  ).rejects.toThrow('deployment-retire-observation-catalog-active');
  expect(await readFile(file, 'utf8')).toBe(before);
});

/*
 * A deployment removed by hand — its catalog entry and its root gone, nobody running the retirement
 * — once held the node's release journal for every consumer: the page named a reseal of a journal
 * that will never come back. The page names the retirement instead, the reseal refuses with the
 * same words, a preview says what the retirement touches without touching it, and the retirement
 * lets the reader on.
 */
test('a deployment removed by hand is retired, never resealed, and its preview changes nothing', async () => {
  const f = await fixture();
  /* The node read the deployment's journal; then its root went, with no retirement. */
  const identity = f.after.observation;
  const runtimeRoot = path.join(f.root, identity.projectId);
  const read = await f.exporter.read({ after: f.failed.cursor, limit: 50 });
  if (read.status !== 'ok' || !read.nextCursor) throw new Error('The event is read');
  await rm(runtimeRoot, { recursive: true });
  await f.exporter.reconcile();
  const retireCommand = `deployment-retire --project ${identity.projectId} --deployment primary --environment production --reason runtime-root-removed`;
  const boundary = await f.exporter.read({ after: read.nextCursor });
  expect(boundary).toMatchObject({
    status: 'unavailable',
    identity,
    reason: 'source-unavailable',
    retireCommand,
  });
  expect(boundary).not.toHaveProperty('repairCommand');
  if (boundary.status !== 'unavailable') throw new Error('The boundary is read');

  const index = path.join(f.observationStateRoot, 'index.json');
  const before = await readFile(index, 'utf8');
  const args = [
    '--project',
    identity.projectId,
    '--deployment',
    'primary',
    '--environment',
    'production',
  ];
  const said: string[] = [];
  expect(
    await runObservationJournalResealCli({
      args,
      stateRoot: f.observationStateRoot,
      catalogFile: f.catalogFile,
      write: (line) => said.push(line),
    }),
  ).toBe(1);
  expect(said.splice(0)).toEqual([
    `✗ observation-journal-reseal refused (deployment-removed): the catalog no longer holds this deployment and ${runtimeRoot} is gone, so no journal will come back to follow; retire it instead (preview with --dry-run): ${retireCommand}`,
  ]);

  expect(
    await runDeploymentRetireCli({
      args: [...args, '--dry-run'],
      stateRoot: f.stateRoot,
      profileFile: f.profileFile,
      write: (line) => said.push(line),
    }),
  ).toBe(0);
  expect(said.join('\n').split('\n')).toEqual([
    `deployment-retire --dry-run ${identity.projectId}/primary/production: nothing was changed`,
    '  catalog      not registered; no process or unit to stop',
    `  runtime root ${runtimeRoot} is absent; data stays unless --remove-data yes`,
    '  routes       none',
    '  ports        none',
    '  journal      followed; retirement stops following it and resolves its refusals',
    '  receipt      none yet',
  ]);
  expect(await readFile(index, 'utf8')).toBe(before);
  expect(await readDeploymentRetirement(f.stateRoot, identity)).toBeNull();

  expect(
    await runDeploymentRetireCli({
      args: [...args, '--reason', 'runtime-root-removed'],
      stateRoot: f.stateRoot,
      driver: f.driver,
      write: () => {},
    }),
  ).toBe(0);
  expect(await f.exporter.read({ after: read.nextCursor })).toMatchObject({
    status: 'resolved-control',
    cursor: boundary.cursor,
    identity,
  });
  /* Retired, the deployment is no longer followed: the reseal says so instead of naming the retirement again. */
  expect(
    await runObservationJournalResealCli({
      args,
      stateRoot: f.observationStateRoot,
      catalogFile: f.catalogFile,
      write: (line) => said.push(line),
    }),
  ).toBe(1);
  expect(said.at(-1)).toStartWith(
    '✗ observation-journal-reseal refused (source-not-followed)',
  );
});
