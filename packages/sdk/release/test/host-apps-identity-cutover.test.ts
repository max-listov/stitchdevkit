import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import {
  deploymentReservationFile,
  readDeploymentReservations,
} from '../src/deployment/reservation-registry.ts';
import { importDeploymentReservation } from '../src/deployment/reservations.ts';
import { deploymentRootRegistryFile } from '../src/deployment/root-registry-file.ts';
import { readDeploymentRootRegistry } from '../src/deployment/roots.ts';
import {
  readHostAppsCatalog,
  registerHostAppsDeployment,
} from '../src/host-apps/catalog.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import {
  executeHostAppsIdentityCutover,
  previewHostAppsIdentityCutover,
} from '../src/host-apps/identity-cutover.ts';
import type { HostAppsIdentityCutoverRequest } from '../src/host-apps/identity-cutover-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import {
  activeRuntimeManifestSetPath,
  readActiveRuntimeManifestSet,
} from '../src/runtime/manifest-registry.ts';
import {
  createIdentityCutoverFixture,
  systemdManifest,
} from './fixtures/identity-cutover.ts';

function cutoverDriver(releaseRoot: string): HostAppsDriver {
  return {
    async observe(unit) {
      const running = unit.startsWith('current-');
      return {
        unit,
        loadState: running ? 'loaded' : 'not-found',
        activeState: running ? 'active' : 'inactive',
        subState: running ? 'running' : 'dead',
        result: 'success',
        pid: unit.endsWith('backend.service') ? 101 : 102,
        invocationId: '0123456789abcdef0123456789abcdef',
        restarts: 0,
        activeEnterTimestampMonotonic: 100_000,
        cpuUsageNSec: 1_000_000n,
        memoryCurrentBytes: 64 * 1024 * 1024,
        memoryPeakBytes: null,
        memoryHighBytes: null,
        memoryLimitBytes: 256 * 1024 * 1024,
        memorySwapLimitBytes: 0,
        cpuQuotaPercent: 50,
        tasksCurrent: 4,
        tasksMax: 128,
        oomPolicy: 'stop',
        killMode: 'control-group',
        restart: 'on-failure',
        workingDirectory: releaseRoot,
        restartDelayMs: 2_000,
        startLimitIntervalMs: 10_000,
        startLimitBurst: 5,
      };
    },
    async restart() {},
    async journal() {
      return { status: 'ok', lines: [], cursor: '' };
    },
    async proveBoot() {
      return true;
    },
    async start() {},
    async probe() {
      return true;
    },
  };
}

const tempRoot = temporaryRoots();

describe('host apps identity cutover', () => {
  test('a committed cutover reads historical and new journal events under their original identities', async () => {
    const value = await createIdentityCutoverFixture();
    const observationStateRoot = path.join(value.root, 'observation');
    const old = ReleaseLifecycleEventSchema.parse({
      eventId: `release-lifecycle-${'a'.repeat(64)}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: '2026-09-20T12:00:00.000Z',
      observation: value.source.identity,
      invocationId: randomUUID(),
      attemptId: null,
      sha: value.source.releaseSha,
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
    await appendObservationEvent(value.targetRoot, old);
    const preview = await previewHostAppsIdentityCutover(value);
    if (preview.status !== 'ready') throw new Error('Expected ready cutover');
    expect(
      (
        await executeHostAppsIdentityCutover({
          ...value,
          request: {
            ...value.request,
            requestId: randomUUID(),
            expectedPreviewDigest: preview.digest,
          },
        })
      ).status,
    ).toBe('committed');
    const current = {
      ...old,
      eventId: `release-lifecycle-${'b'.repeat(64)}`,
      observation: value.target.identity,
      sha: value.target.releaseSha,
    };
    await appendObservationEvent(value.targetRoot, current);
    const exporter = createNodeReleaseObservationExporter({
      catalogFile: value.catalogFile,
      stateRoot: observationStateRoot,
    });
    await exporter.reconcile();
    const page = await exporter.read();
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('Expected readable history');
    expect(page.records.map((record) => record.event)).toEqual([old, current]);
    expect(page.records.map((record) => record.identity)).toEqual([
      value.source.identity,
      value.target.identity,
    ]);
    const restarted = createNodeReleaseObservationExporter({
      catalogFile: value.catalogFile,
      stateRoot: observationStateRoot,
    });
    expect((await restarted.reconcile()).appendedRecords).toBe(0);
    expect(await restarted.read()).toEqual(page);
    await appendObservationEvent(value.targetRoot, {
      ...old,
      eventId: `release-lifecycle-${'c'.repeat(64)}`,
    });
    await restarted.reconcile();
    expect(await restarted.read({ after: page.nextCursor })).toMatchObject({
      status: 'corrupt-record',
      reason: 'source-identity-mismatch',
    });
  });

  test('cuts every owner record over once and exposes a replay-safe CLI receipt', async () => {
    const value = await createIdentityCutoverFixture();
    const operator = createHostAppsOperator({
      catalogFile: value.catalogFile,
      driver: cutoverDriver(
        path.join(value.targetRoot, 'releases', value.target.releaseSha),
      ),
      now: () => new Date('2026-09-20T13:00:00.000Z'),
      readUptimeSeconds: async () => 100,
    });
    const previewFile = path.join(value.root, 'preview-request.json');
    await writeFile(previewFile, JSON.stringify(value.request));
    const previewOutput: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['identity-cutover-preview', previewFile, '--json'],
        operator,
        isTTY: false,
        write: (chunk) => previewOutput.push(chunk),
      }),
    ).toBe(0);
    const preview = JSON.parse(previewOutput.join(''));
    expect(preview.status).toBe('ready');
    const executeFile = path.join(value.root, 'execute-request.json');
    await writeFile(
      executeFile,
      JSON.stringify({
        ...value.request,
        requestId: '11111111-1111-4111-8111-111111111111',
        expectedPreviewDigest: preview.digest,
      }),
    );
    const executeOutput: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['identity-cutover-execute', executeFile, '--json'],
        operator,
        isTTY: false,
        write: (chunk) => executeOutput.push(chunk),
      }),
    ).toBe(0);
    expect(JSON.parse(executeOutput.join('')).status).toBe('committed');
    const replay = await operator.identityCutoverExecute(
      JSON.parse(await readFile(executeFile, 'utf8')),
    );
    expect(replay.status).toBe('replayed');
    const conflict = await operator.identityCutoverExecute({
      ...value.request,
      requestId: '11111111-1111-4111-8111-111111111111',
      expectedPreviewDigest: 'f'.repeat(64),
    });
    expect(conflict.status).toBe('idempotency-conflict');

    const catalog = await readHostAppsCatalog(value.catalogFile);
    expect(catalog.revision).toBe(2);
    expect(catalog.deployments).toHaveLength(1);
    expect(catalog.deployments[0]).toMatchObject({
      identity: value.target.identity,
      repositoryId: 'example/current-product',
      runtimeRoot: value.targetRoot,
      targets: value.target.targets,
      routes: value.target.routes,
    });
    expect(catalog.deployments[0]?.releases.map((entry) => entry.releaseSha)).toEqual([
      value.source.releaseSha,
      value.target.releaseSha,
    ]);
    expect((await readDeploymentRootRegistry(value.stateRoot)).deployments).toEqual([
      expect.objectContaining({
        identity: value.target.identity,
        runtimeRoot: value.targetRoot,
      }),
    ]);
    expect(
      (await readDeploymentReservations(value.stateRoot)).reservations.map((entry) => ({
        identity: entry.identity,
        variable: entry.variable,
        port: entry.port,
      })),
    ).toEqual([
      { identity: value.target.identity, variable: 'BACKEND_PORT', port: 3220 },
      { identity: value.target.identity, variable: 'PORT', port: 3221 },
    ]);
    expect((await readActiveRuntimeManifestSet(value.targetRoot)).manifests).toEqual([
      expect.objectContaining({
        identity: value.target.identity,
        releaseSha: value.target.releaseSha,
      }),
    ]);
    expect((await operator.reconcile()).outcome).toBe('ok');
    expect(
      (await operator.snapshot()).rows.map((row) => [row.process, row.state]),
    ).toEqual([
      ['backend', 'running'],
      ['frontend', 'running'],
    ]);
  });

  test('refuses a stale preview before mutation', async () => {
    const value = await createIdentityCutoverFixture();
    const preview = await previewHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: value.request,
    });
    expect(preview.status).toBe('ready');
    if (preview.status !== 'ready') throw new Error('preview refused');
    const unrelated = systemdManifest({
      projectId: 'unrelated',
      repositoryId: 'example/unrelated',
      releaseSha: 'c'.repeat(40),
      unitPrefix: 'unrelated',
    });
    await registerHostAppsDeployment({
      catalogFile: value.catalogFile,
      runtimeRoot: path.join(value.root, 'unrelated'),
      manifest: unrelated,
    });
    const result = await executeHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: {
        ...value.request,
        requestId: randomUUID(),
        expectedPreviewDigest: preview.digest,
      },
    });
    expect(result.status).toBe('stale-preview');
    expect(
      (await readHostAppsCatalog(value.catalogFile)).deployments.some((entry) =>
        canonicalJson(entry.identity).includes('legacy-product'),
      ),
    ).toBe(true);
  });

  test('restores the exact pre-cutover snapshot after a midpoint failure', async () => {
    const value = await createIdentityCutoverFixture();
    const preview = await previewHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: value.request,
    });
    if (preview.status !== 'ready') throw new Error('preview refused');
    const files = [
      activeRuntimeManifestSetPath(value.targetRoot),
      value.catalogFile,
      deploymentRootRegistryFile(value.stateRoot),
      deploymentReservationFile(value.stateRoot),
    ];
    const before = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    const result = await executeHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: {
        ...value.request,
        requestId: randomUUID(),
        expectedPreviewDigest: preview.digest,
      },
      afterWrite: async (_name, index) => {
        if (index === 2) throw new Error('fixture-midpoint-failure');
      },
    });
    expect(result).toEqual({
      schema: 'host-apps-identity-cutover-execute/v1',
      status: 'failed',
      reason: 'rolled-back',
    });
    expect(await Promise.all(files.map((file) => readFile(file, 'utf8')))).toEqual(
      before,
    );
  });

  test('rolls an identity cutover back through the same transaction', async () => {
    const value = await createIdentityCutoverFixture();
    const forwardPreview = await previewHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: value.request,
    });
    if (forwardPreview.status !== 'ready') throw new Error('preview refused');
    expect(
      (
        await executeHostAppsIdentityCutover({
          stateRoot: value.stateRoot,
          catalogFile: value.catalogFile,
          request: {
            ...value.request,
            requestId: randomUUID(),
            expectedPreviewDigest: forwardPreview.digest,
          },
        })
      ).status,
    ).toBe('committed');

    await unlink(path.join(value.targetRoot, 'current'));
    await symlink(
      path.join('releases', value.source.releaseSha),
      path.join(value.targetRoot, 'current'),
    );
    const reverseRequest: HostAppsIdentityCutoverRequest = {
      schema: 'host-apps-identity-cutover-request/v1',
      sourceIdentity: value.target.identity,
      targetRuntimeRoot: value.targetRoot,
      targetReleaseSha: value.source.releaseSha,
      expectedCatalogRevision: 2,
    };
    const reversePreview = await previewHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: reverseRequest,
    });
    if (reversePreview.status !== 'ready') throw new Error('reverse preview refused');
    expect(
      (
        await executeHostAppsIdentityCutover({
          stateRoot: value.stateRoot,
          catalogFile: value.catalogFile,
          request: {
            ...reverseRequest,
            requestId: randomUUID(),
            expectedPreviewDigest: reversePreview.digest,
          },
        })
      ).status,
    ).toBe('committed');

    expect(
      (await readHostAppsCatalog(value.catalogFile)).deployments[0]?.identity,
    ).toEqual(value.source.identity);
    /* The marks move with the reversal: the restored release is its own again. */
    expect(
      (await readHostAppsCatalog(value.catalogFile)).deployments[0]?.releases.map(
        (release) => [release.releaseSha, release.identity?.projectId],
      ),
    ).toEqual([
      [value.source.releaseSha, undefined],
      [value.target.releaseSha, 'current-product'],
    ]);
    expect((await readDeploymentRootRegistry(value.stateRoot)).deployments[0]).toEqual(
      expect.objectContaining({
        identity: value.source.identity,
        runtimeRoot: value.targetRoot,
      }),
    );
    expect(
      (await readDeploymentReservations(value.stateRoot)).reservations.every(
        (entry) => canonicalJson(entry.identity) === canonicalJson(value.source.identity),
      ),
    ).toBe(true);
    expect((await readActiveRuntimeManifestSet(value.targetRoot)).manifests[0]).toEqual(
      expect.objectContaining({
        identity: value.source.identity,
        releaseSha: value.source.releaseSha,
      }),
    );
  });

  test('rejects target-owned reservations before mutation', async () => {
    const value = await createIdentityCutoverFixture();
    await importDeploymentReservation({
      stateRoot: value.stateRoot,
      identity: value.target.identity,
      variable: 'CONFLICT_PORT',
      port: 3999,
    });
    const preview = await previewHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: value.request,
    });
    expect(preview).toEqual({
      schema: 'host-apps-identity-cutover-preview/v1',
      status: 'refused',
      reason: 'target-reservation-exists',
    });
    expect((await readHostAppsCatalog(value.catalogFile)).revision).toBe(1);
  });

  test('reconcile reports a missing active manifest without writing under runtime root', async () => {
    const root = await tempRoot('devkit-read-only-reconcile-');
    const stateRoot = path.join(root, 'owner');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const runtimeRoot = path.join(root, 'does-not-exist');
    await mkdir(stateRoot, { recursive: true });
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot,
      manifest: systemdManifest({
        projectId: 'missing-runtime',
        repositoryId: 'example/missing-runtime',
        releaseSha: 'd'.repeat(40),
        unitPrefix: 'missing',
      }),
    });
    const receipt = await createHostAppsOperator({ catalogFile }).reconcile();
    expect(receipt.outcome).toBe('degraded');
    expect(receipt.targets.map((entry) => entry.status)).toEqual([
      'active-manifest-missing',
      'active-manifest-missing',
    ]);
    expect(await Bun.file(runtimeRoot).exists()).toBe(false);
    expect(await Bun.file(path.join(stateRoot, 'last-reconcile.json')).exists()).toBe(
      true,
    );
  });
});

describe('releases from before an identity cutover', () => {
  async function cutOver(
    value: Awaited<ReturnType<typeof createIdentityCutoverFixture>>,
  ) {
    const preview = await previewHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: value.request,
    });
    if (preview.status !== 'ready') throw new Error(`preview ${preview.status}`);
    const result = await executeHostAppsIdentityCutover({
      stateRoot: value.stateRoot,
      catalogFile: value.catalogFile,
      request: {
        ...value.request,
        requestId: randomUUID(),
        expectedPreviewDigest: preview.digest,
      },
    });
    expect(result.status).toBe('committed');
    return preview;
  }

  test('are named by the preview and marked with the identity they were sealed under', async () => {
    const value = await createIdentityCutoverFixture();
    const preview = await cutOver(value);
    expect(preview.target.releasesBeforeCutover).toEqual([value.source.releaseSha]);
    const [deployment] = (await readHostAppsCatalog(value.catalogFile)).deployments;
    expect(deployment?.identity).toEqual(value.target.identity);
    expect(deployment?.releases).toEqual([
      {
        releaseSha: value.source.releaseSha,
        targets: value.source.targets,
        identity: value.source.identity,
      },
      { releaseSha: value.target.releaseSha, targets: value.target.targets },
    ]);
  });

  test('are named by the doctor, which stays ok because the contract declares them', async () => {
    const value = await createIdentityCutoverFixture();
    await cutOver(value);
    const operator = createHostAppsOperator({
      catalogFile: value.catalogFile,
      driver: cutoverDriver(
        path.join(value.targetRoot, 'releases', value.target.releaseSha),
      ),
      readUptimeSeconds: async () => 100,
    });
    const output: string[] = [];
    await runHostAppsCli({
      args: ['doctor', '--json'],
      operator,
      isTTY: false,
      write: (chunk) => output.push(chunk),
    });
    expect(JSON.parse(output.join('')).releasesNotRollbackable).toEqual([
      {
        deployment: value.target.identity,
        releaseSha: value.source.releaseSha,
        identity: value.source.identity,
        reason: 'sealed-under-another-identity',
      },
    ]);
  });

  test('are found from the sealed manifest on a node cut over before the mark existed', async () => {
    const value = await createIdentityCutoverFixture();
    await cutOver(value);
    /* The catalog a node wrote before this contract: same rows, no mark. */
    const catalog = await readHostAppsCatalog(value.catalogFile);
    const unmarked = {
      ...catalog,
      deployments: catalog.deployments.map((deployment) => ({
        ...deployment,
        releases: deployment.releases.map(({ releaseSha, targets }) => ({
          releaseSha,
          targets,
        })),
      })),
    };
    await writeFile(value.catalogFile, `${JSON.stringify(unmarked, null, 2)}\n`);
    const operator = createHostAppsOperator({ catalogFile: value.catalogFile });
    expect(await operator.releasesOfAnotherIdentity()).toEqual([
      {
        deployment: value.target.identity,
        releaseSha: value.source.releaseSha,
        identity: value.source.identity,
      },
    ]);

    /* The next registration writes the mark down from the same fact. */
    const next = systemdManifest({
      projectId: 'current-product',
      repositoryId: 'example/current-product',
      releaseSha: 'c'.repeat(40),
      unitPrefix: 'current',
    });
    await registerHostAppsDeployment({
      catalogFile: value.catalogFile,
      runtimeRoot: value.targetRoot,
      manifest: next,
    });
    const releases = (await readHostAppsCatalog(value.catalogFile)).deployments[0]
      ?.releases;
    expect(
      releases?.map((release) => [release.releaseSha, release.identity?.projectId]),
    ).toEqual([
      [value.source.releaseSha, 'legacy-product'],
      [value.target.releaseSha, undefined],
      [next.releaseSha, undefined],
    ]);
  });
});
