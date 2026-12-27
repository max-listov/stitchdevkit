import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import {
  DEPLOYMENT_RETIREMENT_STEPS,
  DeploymentRetirementSchema,
  deploymentRetirementFile,
} from '../src/deployment/retirement.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { HostAppsIdentityCutoverReceiptSchema } from '../src/host-apps/identity-cutover-contract.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/register-source.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { digest, identityKey } from '../src/node/observation/release-identity.ts';
import { readState, writeState } from '../src/node/observation/release-state.ts';
import { NodeIdentityLineageReadInputSchema } from '../src/node/read/identity-lineage-contract.ts';
import { readCompatibleResidentNodeResponse } from '../src/node/read/read-only-contract.ts';
import { readNodeTargets } from '../src/node/read/targets-read.ts';
import { StrictReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';

const tempRoot = temporaryRoots();
function identity(projectId: string): ReleaseObservationIdentity {
  return {
    schemaVersion: 1,
    projectId,
    deploymentId: 'primary',
    environment: 'production',
  };
}
function receipt(source: string, target: string, revision: number) {
  return HostAppsIdentityCutoverReceiptSchema.parse({
    schema: 'host-apps-identity-cutover-receipt/v1',
    requestId: randomUUID(),
    previewDigest: 'a'.repeat(64),
    committedAt: '2026-09-27T10:00:00.000Z',
    sourceIdentity: identity(source),
    targetIdentity: identity(target),
    targetRepositoryId: `example/${target}`,
    targetRuntimeRoot: `/srv/${target}`,
    targetReleaseSha: 'a'.repeat(40),
    catalogRevision: revision,
    rootRevision: revision,
    reservationRevision: revision,
    observationHistory: { sourceRuntimeRoot: `/srv/${source}`, throughCursor: null },
  });
}
async function fixture(
  receipts: ReturnType<typeof receipt>[],
  project = 'gamma',
  revision = 3,
) {
  const root = await tempRoot('identity-lineage-');
  const owner = path.join(root, 'apps');
  const directory = path.join(owner, 'identity-cutovers', 'receipts');
  await mkdir(directory, { recursive: true });
  const catalogFile = path.join(owner, 'catalog.json');
  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision,
    deployments: [
      {
        identity: identity(project),
        repositoryId: `example/${project}`,
        runtimeRoot: `/srv/${project}`,
        targets: [],
        routes: [],
        releases: [],
        ownedSystemdTargets: [],
        registeredAt: '2026-09-27T10:00:00.000Z',
      },
    ],
  });
  await writeFile(catalogFile, JSON.stringify(catalog));
  const store = async (value: ReturnType<typeof receipt>) =>
    writeFile(path.join(directory, `${value.requestId}.json`), JSON.stringify(value));
  for (const value of receipts) await store(value);
  const read = async (after: string | null = null, limit = 100) => {
    const result = await readNodeTargets(catalogFile, { lineage: { after, limit } });
    if (!result.lineage) throw new Error('missing requested lineage');
    return result.lineage;
  };
  return { root, catalog, catalogFile, directory, store, read };
}

test('only explicit cutovers join identities; pages and a fresh process retain receipt identity', async () => {
  const first = receipt('alpha', 'beta', 2);
  const second = receipt('beta', 'gamma', 3);
  const f = await fixture([second, first]);
  const normal = await readNodeTargets(f.catalogFile);
  expect('lineage' in normal).toBe(false);
  const page = await f.read(null, 1);
  if (page.status !== 'ok') throw new Error('expected lineage');
  expect(page.records).toEqual([
    {
      receiptId: first.requestId,
      receiptDigest: digest(first),
      sourceIdentity: first.sourceIdentity,
      targetIdentity: first.targetIdentity,
      currentIdentity: second.targetIdentity,
      committedAt: first.committedAt,
      catalogRevision: 2,
    },
  ]);
  expect(page.complete).toBe(false);
  const next = await f.read(page.nextCursor, 1);
  expect(next).toMatchObject({
    status: 'ok',
    complete: true,
    nextCursor: null,
    records: [{ receiptId: second.requestId }],
  });
  const child = await runProcess(
    [
      process.execPath,
      '-e',
      `import { readNodeTargets } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/node/read/targets-read.ts'))}; console.log(JSON.stringify((await readNodeTargets(${JSON.stringify(f.catalogFile)}, {lineage:{after:null,limit:1}})).lineage));`,
    ],
    process.cwd(),
  );
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual(page);
  await writeFile(f.catalogFile, JSON.stringify({ ...f.catalog, revision: 4 }));
  expect(await f.read(page.nextCursor)).toMatchObject({ status: 'stale-cursor' });
  const independent = await fixture([]);
  expect(await independent.read()).toMatchObject({
    status: 'ok',
    records: [],
    complete: true,
  });
});

test('foreign, future, preview-only and ambiguous evidence cannot create a transition', async () => {
  const proof = receipt('beta', 'gamma', 3);
  for (const candidate of [
    { ...proof, targetRuntimeRoot: '/srv/foreign' },
    { ...proof, targetRepositoryId: 'example/foreign' },
    { ...proof, catalogRevision: 4 },
  ]) {
    const f = await fixture([candidate]);
    expect(await f.read()).toMatchObject({ status: 'ok', records: [] });
  }
  const ambiguous = await fixture([proof, { ...proof, requestId: randomUUID() }]);
  expect(await ambiguous.read()).toMatchObject({
    status: 'unavailable',
    reason: 'ambiguous-lineage',
  });
  const preview = await fixture([]);
  await writeFile(path.join(preview.root, 'preview.json'), JSON.stringify(proof));
  expect(await preview.read()).toMatchObject({ status: 'ok', records: [] });
});

test('revision order permits identity names to be reused, without following a guessed old root', async () => {
  const first = receipt('alpha', 'beta', 2);
  const second = receipt('beta', 'alpha', 3);
  const third = receipt('alpha', 'beta', 4);
  const f = await fixture([first, second, third], 'beta', 4);
  const page = await f.read();
  if (page.status !== 'ok') throw new Error('expected lineage');
  expect(page.records.map((value) => value.receiptId)).toEqual([
    first.requestId,
    second.requestId,
    third.requestId,
  ]);
  const { observationHistory: _history, ...withoutHistory } = third;
  await f.store(withoutHistory);
  const partial = await f.read();
  if (partial.status !== 'ok') throw new Error('expected proven edge');
  expect(partial.records.map((value) => value.receiptId)).toEqual([third.requestId]);
});

test('disk and cursor limits fail closed and an ordinary reader does not read receipts', async () => {
  const proof = receipt('beta', 'gamma', 3);
  const f = await fixture([]);
  const target = path.join(f.directory, `${proof.requestId}.json`);
  await symlink(f.catalogFile, target);
  expect(await f.read()).toMatchObject({
    status: 'unavailable',
    reason: 'evidence-unavailable',
  });
  expect((await readNodeTargets(f.catalogFile)).revision).toBe(3);
  await rm(target);
  await writeFile(target, 'x'.repeat(65537));
  expect(await f.read()).toMatchObject({
    status: 'unavailable',
    reason: 'limit-exceeded',
  });
  await writeFile(target, '{bad-json');
  expect(await f.read()).toMatchObject({
    status: 'unavailable',
    reason: 'evidence-unavailable',
  });
  for (const value of [
    { after: '../escape', limit: 1 },
    { after: null, limit: 101 },
    { after: null, limit: 0 },
    { after: null, limit: 1, root: '/srv' },
  ]) {
    expect(NodeIdentityLineageReadInputSchema.safeParse(value).success).toBe(false);
  }
});

test('a node without cutovers has no receipt directory; a symlink is not an empty history', async () => {
  const f = await fixture([]);
  await rm(f.directory, { recursive: true });
  expect(await f.read()).toMatchObject({ status: 'ok', records: [], complete: true });
  const foreign = path.join(f.root, 'foreign');
  await mkdir(foreign);
  await symlink(foreign, f.directory);
  expect(await f.read()).toMatchObject({
    status: 'unavailable',
    reason: 'evidence-unavailable',
  });
});

function failedMigrateEvent(input: {
  projectId: string;
  repositoryId: string;
  sha: string;
  occurredAt: string;
}) {
  return StrictReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${digest({ projectId: input.projectId, occurredAt: input.occurredAt, stage: 'migrate' })}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: input.occurredAt,
    observation: identity(input.projectId),
    invocationId: randomUUID(),
    attemptId: randomUUID(),
    sha: input.sha,
    payload: {
      releaseContent: {
        status: 'declared',
        schema: 'release-content/v1',
        repositoryId: input.repositoryId,
        sha: input.sha,
        units: [
          {
            version: '2026.12.07.1',
            unit: {
              id: 'app',
              kind: 'application',
              manifest: 'package.json',
              tagPrefix: 'v',
              changelog: 'CHANGELOG.md',
              shippingPaths: ['src'],
              targets: ['production'],
              members: [],
              versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
            },
            manifest: {
              path: 'package.json',
              sha256: '1'.repeat(64),
              bytes: 128,
            },
            changelog: {
              path: 'CHANGELOG.md',
              sha256: '2'.repeat(64),
              bytes: 256,
            },
            notes: {
              status: 'declared',
              text: 'Initial release.',
            },
          },
        ],
      },
      schemaVersion: 1,
      phase: 'production',
      state: 'failed',
      operatorStage: null,
      productionStage: 'migrate',
      transitionOrdinal: 4,
      plannedStages: null,
      evidence: { kind: 'attempt', path: null },
      logArtifact: null,
      cleanupLogArtifact: null,
      liveLogReference: null,
      abandonment: null,
      releaseIntent: { status: 'not-provided' },
      processActivation: null,
      recovery: 'not-needed',
      recoveryReasons: [],
    },
  });
}

test('a first deployment that fails before activate appears in owner lineage deployments with its repositoryId', async () => {
  const f = await fixture([], 'alpha', 5);
  const ownerStateRoot = path.dirname(f.catalogFile);
  const observationStateRoot = path.join(f.root, 'node-release-observation');
  const betaRoot = path.join(f.root, 'srv', 'beta');
  await mkdir(betaRoot, { recursive: true });

  const assignedAt = '2026-12-07T01:17:46.018Z';
  const assigned = await assignDeploymentRoot({
    stateRoot: ownerStateRoot,
    identity: identity('beta'),
    declaredRoot: betaRoot,
    now: () => new Date(assignedAt),
  });
  expect(assigned).toEqual({
    status: 'assigned',
    runtimeRoot: betaRoot,
    origin: 'declared',
  });

  expect(
    await registerNodeReleaseObservationSource({
      identity: identity('beta'),
      runtimeRoot: betaRoot,
      stateRoot: observationStateRoot,
    }),
  ).toBe('registered');
  await appendObservationEvent(
    betaRoot,
    failedMigrateEvent({
      projectId: 'beta',
      repositoryId: 'example/beta',
      sha: 'b'.repeat(40),
      occurredAt: '2026-12-07T01:20:29.000Z',
    }),
  );
  const exporter = createNodeReleaseObservationExporter({
    catalogFile: f.catalogFile,
    stateRoot: observationStateRoot,
  });
  await exporter.reconcile();

  const withLineage = await readNodeTargets(f.catalogFile, {
    lineage: { after: null, limit: 100 },
  });
  expect(withLineage.lineage).toMatchObject({ status: 'ok', complete: true });
  expect(withLineage.deployments).toEqual([
    {
      identity: identity('alpha'),
      repositoryId: 'example/alpha',
      runtimeRoot: '/srv/alpha',
      registeredAt: '2026-09-27T10:00:00.000Z',
      targets: [],
    },
    {
      identity: identity('beta'),
      repositoryId: 'example/beta',
      runtimeRoot: betaRoot,
      registeredAt: assignedAt,
      targets: [],
    },
  ]);

  /* Compatible wire reader accepts the same response without contract drift. */
  const compatible = readCompatibleResidentNodeResponse({
    schema: 'resident-node-read-response/v1',
    requestId: randomUUID(),
    status: 'ok',
    operation: 'node-targets-read',
    result: withLineage,
  });
  expect(compatible.status).toBe('supported');
  if (compatible.status !== 'supported' || compatible.response.status !== 'ok') {
    throw new Error('expected supported node-targets-read response');
  }
  expect(compatible.response.result).toMatchObject({
    deployments: [
      { identity: identity('alpha'), repositoryId: 'example/alpha' },
      { identity: identity('beta'), repositoryId: 'example/beta' },
    ],
  });

  /* Once beta activates and enters catalog.json, it appears once with its activated targets. */
  await registerHostAppsDeployment({
    catalogFile: f.catalogFile,
    runtimeRoot: betaRoot,
    registeredAt: '2026-12-07T01:25:00.000Z',
    manifest: ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity: identity('beta'),
      repositoryId: 'example/beta',
      releaseSha: 'b'.repeat(40),
      rollbackIdentity: null,
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          id: 'api',
          kind: 'systemd',
          unit: 'beta-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: {
            app: 'beta',
            process: 'beta-api',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'f'.repeat(64),
              executable: 'dist/index.js',
              cwd: '.',
              environmentFile: 'runtime/systemd/beta-api.environment',
              probe: { kind: 'application-state', timeoutMs: 5_000 },
            },
          },
        },
      ],
      routes: [],
    }),
  });
  const afterActivate = await readNodeTargets(f.catalogFile, {
    lineage: { after: null, limit: 100 },
  });
  expect(afterActivate.deployments.map((entry) => entry.identity.projectId)).toEqual([
    'alpha',
    'beta',
  ]);
  expect(afterActivate.deployments[1]).toMatchObject({
    identity: identity('beta'),
    repositoryId: 'example/beta',
    releaseSha: 'b'.repeat(40),
    runtimeRoot: betaRoot,
    registeredAt: '2026-12-07T01:25:00.000Z',
    targets: [{ id: 'api', kind: 'systemd', unit: 'beta-api.service' }],
  });
});

test('declared roots without events and accepted checkpoints appear, while retired or unaccepted entries stay excluded', async () => {
  const f = await fixture([], 'alpha', 2);
  const ownerStateRoot = path.dirname(f.catalogFile);
  const observationStateRoot = path.join(f.root, 'node-release-observation');

  /* Declared root alone (no observation events yet): visible immediately without inventing repositoryId. */
  const gammaRoot = path.join(f.root, 'srv', 'gamma');
  await assignDeploymentRoot({
    stateRoot: ownerStateRoot,
    identity: identity('gamma'),
    declaredRoot: gammaRoot,
    now: () => new Date('2026-12-07T02:00:00.000Z'),
  });

  /* Accepted checkpoint without deployment-roots.json: visible so journal events never lack an owner entry. */
  const deltaRoot = path.join(f.root, 'srv', 'delta');
  await mkdir(deltaRoot, { recursive: true });
  await registerNodeReleaseObservationSource({
    identity: identity('delta'),
    runtimeRoot: deltaRoot,
    stateRoot: observationStateRoot,
  });
  await appendObservationEvent(
    deltaRoot,
    failedMigrateEvent({
      projectId: 'delta',
      repositoryId: 'example/delta',
      sha: 'd'.repeat(40),
      occurredAt: '2026-12-07T02:05:00.000Z',
    }),
  );
  await createNodeReleaseObservationExporter({
    catalogFile: f.catalogFile,
    stateRoot: observationStateRoot,
  }).reconcile();

  /* Accepted checkpoint without deployment-roots.json and without events yet: falls back to index mtime. */
  const epsilonRoot = path.join(f.root, 'srv', 'epsilon');
  await mkdir(epsilonRoot, { recursive: true });
  await registerNodeReleaseObservationSource({
    identity: identity('epsilon'),
    runtimeRoot: epsilonRoot,
    stateRoot: observationStateRoot,
  });

  /* Unaccepted checkpoint without catalog or root: must NOT appear. */
  const { state } = await readState(observationStateRoot);
  state.checkpoints[identityKey(identity('unaccepted'))] = {
    identity: identity('unaccepted'),
    runtimeRoot: path.join(f.root, 'srv', 'unaccepted'),
    ownerCursor: null,
    active: false,
    accepted: false,
  };
  await writeState(observationStateRoot, state);

  /* Cleanly retired declared root with no new accepted deployment: must NOT appear. */
  const zetaRoot = path.join(f.root, 'srv', 'zeta');
  await assignDeploymentRoot({
    stateRoot: ownerStateRoot,
    identity: identity('zeta'),
    declaredRoot: zetaRoot,
    now: () => new Date('2026-12-07T01:00:00.000Z'),
  });
  const retirementPath = deploymentRetirementFile(ownerStateRoot, identity('zeta'));
  await mkdir(path.dirname(retirementPath), { recursive: true });
  await writeFile(
    retirementPath,
    JSON.stringify(
      DeploymentRetirementSchema.parse({
        schema: 'deployment-retirement/v1',
        revision: 1,
        identity: identity('zeta'),
        reason: 'decommissioned',
        startedAt: '2026-12-07T01:30:00.000Z',
        completed: [...DEPLOYMENT_RETIREMENT_STEPS],
        stoppedAt: null,
        detail: null,
        releasedPorts: [],
        dataRemoved: false,
        completedAt: '2026-12-07T01:31:00.000Z',
        retiredRuntimeRoot: zetaRoot,
      }),
    ),
  );

  const beforeRedeploy = await readNodeTargets(f.catalogFile);
  expect(beforeRedeploy.deployments.map((entry) => entry.identity.projectId)).toEqual([
    'alpha',
    'delta',
    'epsilon',
    'gamma',
  ]);
  const epsilonEntry = beforeRedeploy.deployments.find(
    (entry) => entry.identity.projectId === 'epsilon',
  );
  expect(epsilonEntry).toMatchObject({
    identity: identity('epsilon'),
    runtimeRoot: epsilonRoot,
    targets: [],
  });
  expect(epsilonEntry?.repositoryId).toBeUndefined();
  expect(Number.isNaN(Date.parse(epsilonEntry?.registeredAt ?? ''))).toBe(false);
  expect(
    beforeRedeploy.deployments.find((entry) => entry.identity.projectId === 'gamma'),
  ).toEqual({
    identity: identity('gamma'),
    runtimeRoot: gammaRoot,
    registeredAt: '2026-12-07T02:00:00.000Z',
    targets: [],
  });
  expect(
    beforeRedeploy.deployments.find((entry) => entry.identity.projectId === 'delta'),
  ).toEqual({
    identity: identity('delta'),
    repositoryId: 'example/delta',
    runtimeRoot: deltaRoot,
    registeredAt: '2026-12-07T02:05:00.000Z',
    targets: [],
  });

  /* Starting a fresh deployment for previously retired zeta re-exposes it with its root assignedAt. */
  await registerNodeReleaseObservationSource({
    identity: identity('zeta'),
    runtimeRoot: zetaRoot,
    stateRoot: observationStateRoot,
  });
  const afterRedeploy = await readNodeTargets(f.catalogFile);
  expect(afterRedeploy.deployments.map((entry) => entry.identity.projectId)).toEqual([
    'alpha',
    'delta',
    'epsilon',
    'gamma',
    'zeta',
  ]);
  expect(
    afterRedeploy.deployments.find((entry) => entry.identity.projectId === 'zeta'),
  ).toEqual({
    identity: identity('zeta'),
    runtimeRoot: zetaRoot,
    registeredAt: '2026-12-07T01:00:00.000Z',
    targets: [],
  });

  /* Re-issuing a root strictly after an older completed retirement exposes it immediately before observation. */
  const etaRoot = path.join(f.root, 'srv', 'eta');
  const etaRetirementPath = deploymentRetirementFile(ownerStateRoot, identity('eta'));
  await writeFile(
    etaRetirementPath,
    JSON.stringify(
      DeploymentRetirementSchema.parse({
        schema: 'deployment-retirement/v1',
        revision: 1,
        identity: identity('eta'),
        reason: 'earlier-retirement',
        startedAt: '2026-12-07T01:00:00.000Z',
        completed: [...DEPLOYMENT_RETIREMENT_STEPS],
        stoppedAt: null,
        detail: null,
        releasedPorts: [],
        dataRemoved: true,
        completedAt: '2026-12-07T01:05:00.000Z',
        retiredRuntimeRoot: etaRoot,
      }),
    ),
  );
  await assignDeploymentRoot({
    stateRoot: ownerStateRoot,
    identity: identity('eta'),
    declaredRoot: etaRoot,
    now: () => new Date('2026-12-07T02:30:00.000Z'),
  });
  const afterReissue = await readNodeTargets(f.catalogFile);
  expect(
    afterReissue.deployments.find((entry) => entry.identity.projectId === 'eta'),
  ).toEqual({
    identity: identity('eta'),
    runtimeRoot: etaRoot,
    registeredAt: '2026-12-07T02:30:00.000Z',
    targets: [],
  });

  /* Corrupt deployment-roots.json fails closed rather than silently dropping pre-activation roots. */
  await writeFile(
    path.join(ownerStateRoot, 'deployment-roots.json'),
    '{not-valid-json\n',
  );
  await expect(readNodeTargets(f.catalogFile)).rejects.toThrow(
    'deployment-root-registry-corrupt',
  );
});
