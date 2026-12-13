import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { writeDeploymentRootRegistryUnderLock } from '../src/deployment/roots.ts';
import {
  EpochSubjectError,
  readReleaseRuns,
  resolveEpochSubject,
} from '../src/epochs/subject.ts';
import {
  type NodeReleaseObservationEvent,
  NodeReleaseObservationEventSchema,
  NodeReleaseObservationPageSchema,
} from '../src/node/observation/release-contract.ts';
import { identity } from './epochs-host-fixture.ts';

const tempRoot = temporaryRoots();

const SHA = 'a'.repeat(40);
const OBSERVED_ROOT_ASSIGNED_AT = '2026-09-01T00:00:00.000Z';

const manifest = ProductionRuntimeManifestSchema.parse({
  schema: 'runtime-manifest/v1',
  identity,
  releaseSha: SHA,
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
      unit: 'sample-api.service',
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: [],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      operator: { app: 'sample', log: { kind: 'file', relativePath: 'logs/api.log' } },
    },
    {
      id: 'worker',
      kind: 'systemd',
      unit: 'sample-worker.service',
      lifecycle: 'continuous',
      criticality: 'non-critical',
      probes: [],
      resourceBudget: { memoryMb: 128, cpuPercent: 20 },
      operator: { app: 'sample', log: { kind: 'file', relativePath: 'logs/worker.log' } },
    },
    {
      id: 'cache',
      kind: 'docker',
      containerName: 'sample-cache',
      lifecycle: 'continuous',
      criticality: 'non-critical',
      probes: [],
      resourceBudget: { memoryMb: 128, cpuPercent: 20 },
    },
    {
      id: 'web',
      kind: 'static',
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: [],
      serving: { root: 'packages/app/dist' },
    },
  ],
  routes: [],
});

async function node(options: { registered?: boolean; active?: boolean } = {}) {
  const root = await tempRoot('epochs-subject-');
  const nodeStateRoot = path.join(root, 'node');
  const runtimeRoot = path.join(root, 'srv', 'sample');
  const artifact = path.join(
    runtimeRoot,
    'releases',
    SHA,
    '.release/runtime-manifest.json',
  );
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, JSON.stringify(manifest));
  if (options.registered !== false)
    await writeDeploymentRootRegistryUnderLock(nodeStateRoot, {
      schema: 'deployment-roots/v1',
      revision: 1,
      deployments: [
        {
          identity,
          runtimeRoot,
          origin: 'declared',
          assignedAt: OBSERVED_ROOT_ASSIGNED_AT,
        },
      ],
    });
  await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
  if (options.active !== false)
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity,
            releaseSha: SHA,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(manifest))
              .digest('hex'),
            activatedAt: '2026-10-01T03:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
  return { root, nodeStateRoot, runtimeRoot, artifact };
}

describe('resolving the subject of an epoch', () => {
  test('identity -> runtime root -> serving release, with targets split by what their logs allow', async () => {
    const host = await node();
    const subject = await resolveEpochSubject({
      identity,
      nodeStateRoot: host.nodeStateRoot,
    });
    expect(subject).toMatchObject({
      runtimeRoot: host.runtimeRoot,
      releaseSha: SHA,
      activatedAt: '2026-10-01T03:00:00.000Z',
      systemdTargets: [
        {
          id: 'api',
          unit: 'sample-api.service',
          log: { kind: 'file', relativePath: 'logs/api.log' },
        },
        {
          id: 'worker',
          unit: 'sample-worker.service',
          log: { kind: 'file', relativePath: 'logs/worker.log' },
        },
      ],
      unreadTargets: [{ id: 'cache', kind: 'docker' }],
    });
  });

  test('preserves systemd journal namespace and default host journal log sources from the runtime manifest', async () => {
    const root = await tempRoot('epochs-subject-journal-');
    const nodeStateRoot = path.join(root, 'node');
    const runtimeRoot = path.join(root, 'srv', 'journal-app');
    const journalManifest = ProductionRuntimeManifestSchema.parse({
      ...manifest,
      targets: [
        {
          id: 'backend',
          kind: 'systemd',
          unit: 'sample-backend.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: {
            app: 'sample',
            log: { kind: 'journal', namespace: 'devkit-0123456789abcdef01234567' },
          },
        },
        {
          id: 'legacy-journal',
          kind: 'systemd',
          unit: 'legacy-journal.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 20 },
          operator: {
            app: 'sample',
            log: { kind: 'journal' },
          },
        },
      ],
    });
    const artifact = path.join(
      runtimeRoot,
      'releases',
      SHA,
      '.release/runtime-manifest.json',
    );
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, JSON.stringify(journalManifest));
    await writeDeploymentRootRegistryUnderLock(nodeStateRoot, {
      schema: 'deployment-roots/v1',
      revision: 1,
      deployments: [
        {
          identity,
          runtimeRoot,
          origin: 'declared',
          assignedAt: OBSERVED_ROOT_ASSIGNED_AT,
        },
      ],
    });
    await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity,
            releaseSha: SHA,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(journalManifest))
              .digest('hex'),
            activatedAt: '2026-10-01T03:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    const subject = await resolveEpochSubject({ identity, nodeStateRoot });
    expect(subject.systemdTargets).toEqual([
      {
        id: 'backend',
        unit: 'sample-backend.service',
        log: { kind: 'journal', namespace: 'devkit-0123456789abcdef01234567' },
      },
      {
        id: 'legacy-journal',
        unit: 'legacy-journal.service',
        log: { kind: 'journal', namespace: null },
      },
    ]);
  });

  test('an unknown deployment and a deployment with no active release are named', async () => {
    const unregistered = await node({ registered: false });
    await expect(
      resolveEpochSubject({ identity, nodeStateRoot: unregistered.nodeStateRoot }),
    ).rejects.toMatchObject({
      code: 'deployment-not-on-node',
    });
    const inactive = await node({ active: false });
    await expect(
      resolveEpochSubject({ identity, nodeStateRoot: inactive.nodeStateRoot }),
    ).rejects.toMatchObject({
      code: 'no-active-release',
    });
  });

  test('a manifest that no longer matches the registry digest is refused', async () => {
    const host = await node();
    await writeFile(
      host.artifact,
      JSON.stringify({ ...manifest, rollbackIdentity: { releaseSha: 'b'.repeat(40) } }),
    );
    await expect(
      resolveEpochSubject({ identity, nodeStateRoot: host.nodeStateRoot }),
    ).rejects.toMatchObject({
      code: 'manifest-digest-mismatch',
    });
  });

  test('a manifest reached through a symlinked directory is refused with its cause kept', async () => {
    const host = await node();
    const releaseDirectory = path.dirname(path.dirname(host.artifact));
    const moved = `${releaseDirectory}-real`;
    await rename(releaseDirectory, moved);
    await symlink(moved, releaseDirectory);
    const error = await resolveEpochSubject({
      identity,
      nodeStateRoot: host.nodeStateRoot,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EpochSubjectError);
    expect(error instanceof EpochSubjectError && error.code).toBe('manifest-unreadable');
    expect(error instanceof Error && error.cause).toBeInstanceOf(Error);
  });
});

function event(
  index: number,
  occurredAt: string,
  state: string,
): NodeReleaseObservationEvent {
  const id = `release-lifecycle-${String(index).padStart(64, '0')}`;
  const invocationId = 'e124ba8c-bbf5-4e52-8c11-436cc30279b0';
  return NodeReleaseObservationEventSchema.parse({
    schema: 'node-release-observation-event/v1',
    sequence: index,
    cursor: `nro1_${String(index).padStart(43, 'A')}`,
    identity,
    ownerCursor: `v1-${String(index).padStart(20, '0')}`,
    eventId: id,
    invocationId,
    attemptId: '68ade986-68e1-4540-93fc-1fc0ba46cb1f',
    sha: SHA,
    event: {
      eventId: id,
      eventType: 'release.lifecycle/v1',
      occurredAt,
      observation: identity,
      invocationId,
      attemptId: '68ade986-68e1-4540-93fc-1fc0ba46cb1f',
      sha: SHA,
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'production',
        state,
        operatorStage: null,
        productionStage: 'cleanup',
        transitionOrdinal: index,
        plannedStages: ['sync', 'cleanup'],
        evidence: { kind: 'attempt', path: null },
        logArtifact: null,
        abandonment: null,
      },
    },
    receiptReference: null,
    logReference: null,
  });
}

function lane(records: NodeReleaseObservationEvent[]) {
  return {
    reconcile: async () => ({}),
    read: async () =>
      NodeReleaseObservationPageSchema.parse({
        schema: 'node-release-observation-page/v1',
        status: 'ok',
        records,
        byteLength: JSON.stringify(records).length,
        nextCursor: records.at(-1)?.cursor ?? null,
      }),
  };
}

describe('release runs of the window', () => {
  test('a journal that reaches back before the window covers it', async () => {
    const read = await readReleaseRuns({
      identity,
      since: '2026-10-01T00:00:00.000Z',
      exporter: lane([
        event(1, '2026-09-30T00:00:00.000Z', 'running'),
        event(2, '2026-10-02T00:00:00.000Z', 'verified'),
      ]),
    });
    expect(read.gap).toBe(false);
    expect(read.runs).toHaveLength(1);
    expect(read.runs[0]?.state).toBe('verified');
  });

  test('a journal that begins after the epoch started names the retention gap', async () => {
    const read = await readReleaseRuns({
      identity,
      since: '2026-08-01T00:00:00.000Z',
      exporter: lane([event(1, '2026-10-02T00:00:00.000Z', 'verified')]),
    });
    expect(read.gap).toBe(true);
    expect(read.coverageStartsAt).toBe('2026-10-02T00:00:00.000Z');
  });

  test('an empty journal is a gap, not a window with no releases', async () => {
    const read = await readReleaseRuns({
      identity,
      since: '2026-10-01T00:00:00.000Z',
      exporter: lane([]),
    });
    expect(read).toMatchObject({ runs: [], coverageStartsAt: null, gap: true });
  });

  test('a lane that refuses stops the walk and says why', async () => {
    const read = await readReleaseRuns({
      identity,
      since: '2026-10-01T00:00:00.000Z',
      exporter: {
        reconcile: async () => ({}),
        read: async () =>
          NodeReleaseObservationPageSchema.parse({
            schema: 'node-release-observation-page/v1',
            status: 'unavailable',
            cursor: null,
            identity: null,
            reason: 'index-unavailable',
          }),
      },
    });
    expect(read.stoppedBecause).toBe('unavailable');
    expect(read.gap).toBe(true);
  });
});
