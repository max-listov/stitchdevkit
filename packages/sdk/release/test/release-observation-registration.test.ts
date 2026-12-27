import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { runObservationJournalResealCli } from '../src/node/observation/journal-reseal-cli.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/register-source.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { IndexStateSchema } from '../src/node/observation/release-state-schema.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

async function readIndex(stateRoot: string) {
  return IndexStateSchema.parse(
    JSON.parse(await readFile(path.join(stateRoot, 'index.json'), 'utf8')),
  );
}

test('catalog discovery replaces invocation registration without losing later lifecycle events', async () => {
  const fixture = await manifestReleaseFixture();
  const stateRoot = path.join(fixture.root, 'observation');
  const catalogFile = path.join(fixture.root, 'catalog.json');
  const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  const observation = {
    schemaVersion: 1,
    projectId: fixture.project.id,
    deploymentId: 'primary',
    environment: 'production',
  };
  let notifications = 0;
  let catalogIndex = '';
  let firstAccepted: boolean | undefined;
  const laterIndexes: string[] = [];
  await runRelease(
    ReleaseOptionsSchema.parse({
      ...fixture.options,
      invocationId: '10000000-0000-4000-8000-000000008891',
      nodeObservationStateRoot: stateRoot,
      lifecycleTopic: 'release.fixture.lifecycle',
      lifecycleNotifier: async () => {
        notifications++;
        if (notifications === 1) {
          firstAccepted = Object.values((await readIndex(stateRoot)).checkpoints)[0]
            ?.accepted;
          await writeFile(
            catalogFile,
            JSON.stringify(
              HostAppsCatalogSchema.parse({
                schema: 'host-apps-catalog/v1',
                revision: 1,
                deployments: [
                  {
                    identity: observation,
                    runtimeRoot: fixture.runtimeRoot,
                    targets: [],
                    routes: [],
                    releases: [],
                    ownedSystemdTargets: [],
                    registeredAt: new Date().toISOString(),
                  },
                ],
              }),
            ),
          );
          await exporter.reconcile();
          catalogIndex = await readFile(path.join(stateRoot, 'index.json'), 'utf8');
        } else {
          // A later transition must append its event without reclaiming membership
          // or reserializing the node's index after catalog reconciliation.
          laterIndexes.push(await readFile(path.join(stateRoot, 'index.json'), 'utf8'));
        }
      },
    }),
  );
  // Notification delivery is fail-open: assertions belong outside its callback.
  expect(firstAccepted).toBe(true);
  expect(notifications).toBeGreaterThan(2);
  expect(laterIndexes).toHaveLength(notifications - 1);
  expect(laterIndexes.every((index) => index === catalogIndex)).toBe(true);
  const transferred = IndexStateSchema.parse(JSON.parse(catalogIndex));
  expect(Object.values(transferred.checkpoints)[0]?.accepted).toBe(false);
  await exporter.reconcile();
  const page = await exporter.read({ limit: 500 });
  if (page.status !== 'ok') throw new Error('fixture node lane unavailable');
  const lifecycle = page.records.flatMap((record) =>
    record.event.eventType === 'release.lifecycle/v1' ? [record.event.payload.state] : [],
  );
  expect(lifecycle).toHaveLength(notifications);
  expect(lifecycle).toContain('verified');

  // Registration is run-local. A new invocation discovers its own first append.
  const restartedAcceptance: Array<boolean | undefined> = [];
  await runRelease(
    ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'prewarm',
      invocationId: '10000000-0000-4000-8000-000000008892',
      nodeObservationStateRoot: stateRoot,
      lifecycleTopic: 'release.fixture.lifecycle',
      lifecycleNotifier: async () => {
        restartedAcceptance.push(
          Object.values((await readIndex(stateRoot)).checkpoints)[0]?.accepted,
        );
      },
    }),
  );
  expect(restartedAcceptance.length).toBeGreaterThan(2);
  expect(restartedAcceptance.every((accepted) => accepted === true)).toBe(true);
}, 60_000);

test('conflicting discovery is recorded and retried without corrupting the foreign source', async () => {
  const fixture = await manifestReleaseFixture();
  const stateRoot = path.join(fixture.root, 'observation');
  const foreignRoot = path.join(fixture.root, 'foreign-runtime');
  await registerNodeReleaseObservationSource({
    stateRoot,
    runtimeRoot: foreignRoot,
    identity: {
      schemaVersion: 1,
      projectId: fixture.project.id,
      deploymentId: 'primary',
      environment: 'production',
    },
  });
  let notifications = 0;
  const discoveredRoots: Array<string | undefined> = [];
  await runRelease(
    ReleaseOptionsSchema.parse({
      ...fixture.options,
      invocationId: '10000000-0000-4000-8000-000000008893',
      nodeObservationStateRoot: stateRoot,
      lifecycleTopic: 'release.fixture.lifecycle',
      lifecycleNotifier: async () => {
        notifications++;
        const index = await readIndex(stateRoot);
        discoveredRoots.push(Object.values(index.checkpoints)[0]?.runtimeRoot);
        if (notifications === 1) {
          // An owner repairs the conflict; the next transition must retry discovery.
          index.checkpoints = {};
          await writeFile(path.join(stateRoot, 'index.json'), JSON.stringify(index));
        }
      },
    }),
  );
  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(
      await readFile(
        path.join(fixture.runtimeRoot, 'state', fixture.project.attemptReportFile),
        'utf8',
      ),
    ),
  );
  expect(attempt.status).toBe('verified');
  expect(attempt.observationFailure?.detail).toBe(
    'node-release-observation-source-conflict',
  );
  expect(notifications).toBeGreaterThan(2);
  expect(discoveredRoots).toHaveLength(notifications);
  expect(discoveredRoots[0]).toBe(foreignRoot);
  expect(discoveredRoots.slice(1).every((root) => root === fixture.runtimeRoot)).toBe(
    true,
  );
}, 60_000);

test('failed discovery retries and keeps an uncatalogued failed release observable', async () => {
  const fixture = await manifestReleaseFixture(async () => {
    throw new Error('fixture runtime is unhealthy');
  });
  const stateRoot = path.join(fixture.root, 'observation');
  await writeFile(stateRoot, 'blocks registration');
  let notifications = 0;
  const retriedAcceptance: Array<boolean | undefined> = [];
  await expect(
    runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        invocationId: '10000000-0000-4000-8000-000000008894',
        nodeObservationStateRoot: stateRoot,
        lifecycleTopic: 'release.fixture.lifecycle',
        lifecycleNotifier: async () => {
          notifications++;
          if (notifications === 1) {
            await rm(stateRoot);
            await mkdir(stateRoot);
          } else {
            retriedAcceptance.push(
              Object.values((await readIndex(stateRoot)).checkpoints)[0]?.accepted,
            );
          }
        },
      }),
    ),
  ).rejects.toThrow('fixture runtime is unhealthy');
  expect(notifications).toBeGreaterThan(2);
  expect(retriedAcceptance).toHaveLength(notifications - 1);
  expect(retriedAcceptance.every((accepted) => accepted === true)).toBe(true);
  const catalogFile = path.join(fixture.root, 'catalog.json');
  await writeFile(
    catalogFile,
    JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [],
      }),
    ),
  );
  const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  await exporter.reconcile();
  const page = await exporter.read({ limit: 500 });
  if (page.status !== 'ok') throw new Error('fixture node lane unavailable');
  expect(
    page.records.some(
      (record) =>
        record.event.eventType === 'release.lifecycle/v1' &&
        record.event.payload.state === 'failed',
    ),
  ).toBe(true);
}, 60_000);

/*
 * A release whose deployment's journal went back behind what the node read of it is refused before
 * it writes a record there, with the owner's command; once the owner seals the loss it releases.
 */
test('a release refuses to write into a journal that went back, until its owner seals the loss', async () => {
  const fixture = await manifestReleaseFixture();
  const stateRoot = path.join(fixture.root, 'observation');
  const catalogFile = path.join(fixture.root, 'catalog.json');
  await writeFile(
    catalogFile,
    JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [],
      }),
    ),
  );
  const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  const release = (invocation: string) =>
    runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        ...(invocation === '5' ? {} : { command: 'prewarm' }),
        invocationId: `10000000-0000-4000-8000-00000000889${invocation}`,
        nodeObservationStateRoot: stateRoot,
      }),
    );
  await release('5');
  await exporter.reconcile();
  const journal = path.join(fixture.runtimeRoot, 'state/runtime/observation');
  await rm(journal, { recursive: true });
  await expect(release('6')).rejects.toThrow('node-observation-journal-regressed: ');
  /* Refused before the first write: no journal was begun. */
  await expect(stat(journal)).rejects.toThrow('ENOENT');
  expect(
    await runObservationJournalResealCli({
      args: [
        '--project',
        fixture.project.id,
        '--deployment',
        'primary',
        '--environment',
        'production',
      ],
      stateRoot,
      write: () => {},
    }),
  ).toBe(0);
  await release('7');
}, 60_000);
