import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ManagedApplicationRuntimeDeclarationSchema } from '../src/contract/managed-application-runtime.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import {
  correlateApplicationStopReady,
  publishApplicationStopReadyEvidence,
} from '../src/managed-application/application-stop-ready.ts';
import {
  ApplicationLifecycleBoundarySchema,
  ApplicationStopReadyEventSchema,
} from '../src/managed-application/application-stop-ready-contract.ts';
import { createManagedApplicationRuntimePassport } from '../src/managed-application/managed-application-runtime-preset.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { readCompatibleResidentNodeResponse } from '../src/node/read/read-only-contract.ts';
import { ProcessActivationEvidenceSchema } from '../src/process/process-activation.ts';
import {
  createActivationSetIdentity,
  ReleaseProcessSnapshotSchema,
} from '../src/process/process-binding.ts';

const tempRoot = temporaryRoots();
const sha = 'a'.repeat(40);
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'primary',
  environment: 'production',
};
const bootId = '00000000-0000-4000-8000-000000000001';

async function fixture() {
  const runtimeRoot = await tempRoot('application-stop-ready-');
  const declaration = ManagedApplicationRuntimeDeclarationSchema.parse({
    schema: 'managed-application-runtime-declaration/v1',
    applicationId: 'example',
    componentId: 'api',
    processName: 'api',
    packageRoot: '.',
    entrypoint: 'dist/api.js',
    artifactPaths: ['dist'],
    inputs: ['src/**'],
    runtime: { mode: 'pm2', targetId: 'api', processName: 'api' },
    scripts: {
      check: 'check',
      test: 'test',
      lifecycle: 'test:lifecycle',
      build: 'build',
    },
    readinessProbeId: 'ready',
    shutdown: { gracePeriodMs: 1000, forceTimeoutMs: 2000 },
    roles: [
      { id: 'api', processName: 'api', entrypoint: 'dist/api.js' },
      { id: 'worker', processName: 'worker', entrypoint: 'dist/worker.js' },
    ],
  });
  const passport = createManagedApplicationRuntimePassport({
    identity,
    releaseSha: sha,
    declaration,
  });
  const manifest = ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity,
    releaseSha: sha,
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
        kind: 'pm2',
        id: 'api',
        processName: 'api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['ready'],
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      },
    ],
    managedApplicationRuntime: passport,
  });
  const releaseRoot = path.join(runtimeRoot, 'releases', sha);
  await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
  await writeFile(
    path.join(releaseRoot, '.release/runtime-manifest.json'),
    JSON.stringify(manifest),
  );
  const snapshot = (pid: number) =>
    ReleaseProcessSnapshotSchema.parse({
      pid,
      restartCount: 0,
      startedAt: pid,
      startTime: {
        status: 'known',
        value: pid,
        domain: 'monotonic',
        unit: 'microseconds',
        bootId,
      },
      status: 'online',
      cwd: releaseRoot,
      executable: 'dist/api.js',
      releaseRoot,
      releaseSha: sha,
      definitionCanonical: true,
    });
  const before = { api: snapshot(100), worker: snapshot(200) };
  const after = { api: snapshot(101), worker: snapshot(201) };
  const bindings = {
    api: { sha, releaseRoot, outputs: { dist: 'b'.repeat(64) } },
    worker: { sha, releaseRoot, outputs: { dist: 'b'.repeat(64) } },
  };
  const activation = ProcessActivationEvidenceSchema.parse({
    schemaVersion: 2,
    planDigest: 'b'.repeat(64),
    selectedProcesses: ['api', 'worker'],
    actions: { api: 'reload', worker: 'reload' },
    bindings,
    before,
    after,
    activationSet: createActivationSetIdentity({ logicalReleaseSha: sha, bindings }),
    operations: [],
    activatedAt: '2026-08-31T00:00:10.000Z',
  });
  const attempt = ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    attemptId: randomUUID(),
    invocationId: randomUUID(),
    observation: identity,
    command: 'auto',
    sha,
    previousSha: sha,
    currentSha: sha,
    status: 'verified',
    stage: 'verify',
    startedAt: '2026-08-31T00:00:00.000Z',
    finishedAt: '2026-08-31T00:01:00.000Z',
    failureCount: 0,
    failureKind: null,
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: activation,
    stages: [],
    cleanup: null,
    freshVerification: null,
  });
  const boundary = (role: 'api' | 'worker', kind: 'admission-stopped' | 'ready') => {
    const observed = (kind === 'ready' ? after : before)[role];
    return ApplicationLifecycleBoundarySchema.parse({
      schema: 'application-lifecycle-boundary/v1',
      kind,
      invocationId: attempt.invocationId,
      attemptId: attempt.attemptId,
      applicationId: 'example',
      processName: role,
      role,
      releaseSha: sha,
      declarationSha256: passport.declarationSha256,
      passportSha256: canonicalDigest(passport),
      runtimeManifestSha256: canonicalDigest(manifest),
      epoch: {
        id: `epoch-${observed.pid}`,
        pid: observed.pid,
        startTime: observed.startTime,
      },
      clock: {
        domain: 'host-monotonic/v1',
        bootId,
        milliseconds: kind === 'ready' ? 1250 : 1000,
      },
      occurredAt: '2026-08-31T00:00:10.000Z',
      source: { kind: 'application-attestation', producerId: 'example-lifecycle' },
    });
  };
  const evidence = {
    schema: 'application-stop-ready-input/v1',
    termination: 'clean',
    predecessor: boundary('api', 'admission-stopped'),
    successor: boundary('api', 'ready'),
  };
  const attemptPath = path.join(
    runtimeRoot,
    'state/runtime/attempts',
    `${sha}-${attempt.attemptId}.json`,
  );
  await mkdir(path.dirname(attemptPath), { recursive: true });
  await writeFile(attemptPath, JSON.stringify(attempt));
  return {
    runtimeRoot,
    sha,
    attemptId: attempt.attemptId,
    invocationId: attempt.invocationId ?? '',
    processName: 'api',
    role: 'api',
    evidence,
    attempt,
    boundary,
    attemptPath,
  };
}

describe('application-owned stop-to-ready evidence', () => {
  test('measures independently of supervisor and sampled availability, then reads through the existing node surface', async () => {
    const f = await fixture();
    const before = await readFile(f.attemptPath);
    const record = await publishApplicationStopReadyEvidence(f);
    expect(record.payload).toMatchObject({
      status: 'measured',
      reason: 'complete',
      durationMs: 250,
    });
    expect(await readFile(f.attemptPath)).toEqual(before);
    expect(await publishApplicationStopReadyEvidence(f)).toEqual(record);
    const catalogFile = path.join(f.runtimeRoot, 'catalog.json');
    await writeFile(
      catalogFile,
      JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [
            {
              identity,
              runtimeRoot: f.runtimeRoot,
              targets: [],
              routes: [],
              releases: [],
              ownedSystemdTargets: [],
              registeredAt: '2026-08-31T00:00:00.000Z',
            },
          ],
        }),
      ),
    );
    const exporter = createNodeReleaseObservationExporter({
      catalogFile,
      stateRoot: path.join(f.runtimeRoot, 'node-reader'),
    });
    await exporter.reconcile();
    const page = await exporter.read();
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error(page.status);
    expect(page.records).toHaveLength(1);
    expect(
      ApplicationStopReadyEventSchema.parse(page.records[0]?.event).payload.durationMs,
    ).toBe(250);
    // Compatible clients treat event payloads as versioned owner data, not a closed union.
    const compatible = readCompatibleResidentNodeResponse({
      schema: 'resident-node-read-response/v1',
      requestId: randomUUID(),
      status: 'ok',
      operation: 'node-release-observation-read',
      result: page,
    });
    expect(compatible.status).toBe('supported');
    expect(JSON.stringify(compatible)).toContain('application.stop-ready/v1');
  });

  test('same-SHA attempts and different roles cannot borrow each other’s boundaries', async () => {
    const f = await fixture();
    expect(() =>
      correlateApplicationStopReady({
        ...f,
        attempt: { ...f.attempt, attemptId: randomUUID() },
      }),
    ).toThrow('correlation');
    expect(() =>
      correlateApplicationStopReady({
        ...f,
        evidence: { ...f.evidence, successor: f.boundary('worker', 'ready') },
      }),
    ).toThrow('correlation');
    const worker = await publishApplicationStopReadyEvidence({
      ...f,
      processName: 'worker',
      role: 'worker',
      evidence: {
        ...f.evidence,
        predecessor: f.boundary('worker', 'admission-stopped'),
        successor: f.boundary('worker', 'ready'),
      },
    });
    const api = await publishApplicationStopReadyEvidence(f);
    expect(worker.eventId).not.toBe(api.eventId);
    await expect(
      publishApplicationStopReadyEvidence({
        ...f,
        evidence: {
          ...f.evidence,
          successor: {
            ...f.evidence.successor,
            clock: { ...f.evidence.successor.clock, milliseconds: 1300 },
          },
        },
      }),
    ).rejects.toThrow('conflicting-report');
  });

  test.each(['forced', 'crashed', 'unknown'])(
    '%s does not become a zero-duration clean stop',
    async (termination) => {
      const f = await fixture();
      expect(
        correlateApplicationStopReady({ ...f, evidence: { ...f.evidence, termination } }),
      ).toMatchObject({ status: 'unknown', durationMs: null });
    },
  );

  test('first boot, selective skip, missing and future source contracts remain distinct', async () => {
    const f = await fixture();
    const activation = f.attempt.processActivation;
    if (!activation) throw new Error('fixture activation missing');
    const empty = { ...f.evidence, predecessor: null, successor: null };
    expect(correlateApplicationStopReady({ ...f, evidence: empty })).toMatchObject({
      status: 'unknown',
      reason: 'not-exported',
      durationMs: null,
    });
    expect(
      correlateApplicationStopReady({
        ...f,
        evidence: empty,
        attempt: { ...f.attempt, processActivation: { ...activation, before: {} } },
      }),
    ).toMatchObject({ reason: 'first-boot', durationMs: null });
    expect(
      correlateApplicationStopReady({
        ...f,
        evidence: empty,
        attempt: {
          ...f.attempt,
          processActivation: { ...activation, selectedProcesses: ['worker'] },
        },
      }),
    ).toMatchObject({ status: 'not-applicable', reason: 'unselected-process' });
    expect(
      correlateApplicationStopReady({
        ...f,
        evidence: { ...f.evidence, predecessor: null },
      }),
    ).toMatchObject({ reason: 'incomplete', durationMs: null });
    expect(
      correlateApplicationStopReady({
        ...f,
        evidence: {
          ...f.evidence,
          predecessor: { schema: 'application-lifecycle-boundary/v2' },
        },
      }),
    ).toMatchObject({
      reason: 'incompatible-source',
      notices: [
        {
          side: 'predecessor',
          schema: 'application-lifecycle-boundary/v2',
          reason: 'unsupported-version',
        },
      ],
    });
  });

  test('clock mismatch, reversed boundaries, epoch spoofing and manifest tampering are not measurements', async () => {
    const f = await fixture();
    expect(
      correlateApplicationStopReady({
        ...f,
        evidence: {
          ...f.evidence,
          successor: {
            ...f.evidence.successor,
            clock: { ...f.evidence.successor.clock, bootId: randomUUID() },
          },
        },
      }),
    ).toMatchObject({ reason: 'clock-mismatch', durationMs: null });
    expect(
      correlateApplicationStopReady({
        ...f,
        evidence: {
          ...f.evidence,
          successor: {
            ...f.evidence.successor,
            clock: { ...f.evidence.successor.clock, milliseconds: 900 },
          },
        },
      }),
    ).toMatchObject({ reason: 'clock-order', durationMs: null });
    expect(() =>
      correlateApplicationStopReady({
        ...f,
        evidence: {
          ...f.evidence,
          successor: {
            ...f.evidence.successor,
            epoch: { ...f.evidence.successor.epoch, pid: 999 },
          },
        },
      }),
    ).toThrow('process-epoch');
    await expect(
      publishApplicationStopReadyEvidence({
        ...f,
        evidence: {
          ...f.evidence,
          successor: { ...f.evidence.successor, runtimeManifestSha256: 'f'.repeat(64) },
        },
      }),
    ).rejects.toThrow('manifest-mismatch');
  });

  test('rollback is an exact new attempt, not a reuse of old same-SHA evidence', async () => {
    const f = await fixture();
    const attempt = {
      ...f.attempt,
      attemptId: randomUUID(),
      invocationId: randomUUID(),
      command: 'rollback',
    };
    const parsed = ReleaseAttemptSchema.parse(attempt);
    const bind = (boundary: typeof f.evidence.predecessor) => ({
      ...boundary,
      attemptId: parsed.attemptId,
      invocationId: parsed.invocationId,
    });
    expect(
      correlateApplicationStopReady({
        ...f,
        attempt: parsed,
        evidence: {
          ...f.evidence,
          predecessor: bind(f.evidence.predecessor),
          successor: bind(f.evidence.successor),
        },
      }),
    ).toMatchObject({ status: 'measured', durationMs: 250 });
    expect(() => correlateApplicationStopReady({ ...f, attempt: parsed })).toThrow(
      'correlation',
    );
  });

  test('same-SHA retry has a separate durable report and preserves unavailable source identity', async () => {
    const f = await fixture();
    const first = await publishApplicationStopReadyEvidence(f);
    const next = { ...f.attempt, attemptId: randomUUID(), invocationId: randomUUID() };
    const nextPath = path.join(
      f.runtimeRoot,
      'state/runtime/attempts',
      `${sha}-${next.attemptId}.json`,
    );
    await writeFile(nextPath, JSON.stringify(next));
    await expect(
      publishApplicationStopReadyEvidence({
        ...f,
        attemptId: next.attemptId,
        invocationId: next.invocationId,
      }),
    ).rejects.toThrow('correlation');
    const second = await publishApplicationStopReadyEvidence({
      ...f,
      attemptId: next.attemptId,
      invocationId: next.invocationId,
      evidence: {
        ...f.evidence,
        predecessor: {
          schema: 'application-lifecycle-unavailable/v1',
          producerId: 'example-lifecycle',
          reason: 'retention-gap',
        },
        successor: {
          ...f.evidence.successor,
          attemptId: next.attemptId,
          invocationId: next.invocationId,
        },
      },
    });
    expect(second.eventId).not.toBe(first.eventId);
    expect(second.payload).toMatchObject({
      status: 'unknown',
      reason: 'incomplete',
      durationMs: null,
      notices: [
        { side: 'predecessor', reason: 'retention-gap', producerId: 'example-lifecycle' },
      ],
    });
  });
});
