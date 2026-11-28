import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { createPm2TemporaryProcessTracker } from '../../src/adapters/pm2-handoff-temporary.ts';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../../src/contract/adapters.ts';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import { ReleaseAttemptSchema } from '../../src/engine/outcome-schema.ts';
import { HostAppsCatalogSchema } from '../../src/host-apps/contract.ts';
import type { Pm2TemporaryProcessEvidence } from '../../src/process/pm2-temporary-process-contract.ts';
import { ProcessActivationEvidenceSchema } from '../../src/process/process-activation.ts';

export const temporaryIdentity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'temporary-proof',
  deploymentId: 'primary',
  environment: 'production',
};
export const temporarySha = 'b'.repeat(40);
const roots = temporaryRoots();

export function temporaryContext() {
  const process: ReleaseProcessContext = {
    project: Object.create(null),
    sha: temporarySha,
    releaseRoot: `/srv/example/releases/${temporarySha}`,
    currentLink: '/srv/example/current',
    stateRoot: '/srv/example/state',
    activation: {
      invocationId: randomUUID(),
      attemptId: randomUUID(),
      activationId: randomUUID(),
      sha: temporarySha,
      purpose: 'activation',
    },
  };
  const activation: ReleaseProcessActivationInput = {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    targetBindingStrategy: 'zero-downtime',
    selectedProcesses: ['service'],
    actions: { service: 'reconcile' },
    before: {},
    bindings: {
      service: { sha: temporarySha, releaseRoot: process.releaseRoot, outputs: {} },
    },
    switchCurrent: async () => {},
    checkpoint: async () => {},
  };
  return { process, activation };
}

export function temporaryRow(pmId = 3, createdAt = 1000) {
  return {
    name: 'overlap-west',
    pm_id: pmId,
    pid: 123,
    pm2_env: {
      created_at: createdAt,
      pm_uptime: createdAt + 1,
      DEVKIT_RELEASE_SHA: temporarySha,
      DEVKIT_RELEASE_ROOT: `/srv/example/releases/${temporarySha}`,
    },
  };
}

export async function completedTemporaryEvidence(pmId = 3, createdAt = 1000) {
  const context = temporaryContext();
  let rows: ReturnType<typeof temporaryRow>[] = [];
  const tracker = createPm2TemporaryProcessTracker({
    ...context,
    context: () => undefined,
    checkpoint: async () => {},
    capabilities: {
      declarations: () => [{ logicalProcess: 'service', processName: 'overlap-west' }],
      readInventory: async () => JSON.stringify(rows),
    },
  });
  await tracker.observe('before-start');
  rows = [temporaryRow(pmId, createdAt)];
  await tracker.observe('active');
  await tracker.observe('before-cleanup');
  rows = [];
  await tracker.observe('retired');
  return tracker.evidence();
}

export function temporaryAttempt(temporary?: Pm2TemporaryProcessEvidence) {
  const names = temporary?.entries.map((entry) => entry.logicalProcess).sort() ?? [
    'service',
  ];
  const sha = temporary?.activation.sha ?? temporarySha;
  const processActivation = ProcessActivationEvidenceSchema.parse({
    schemaVersion: 1,
    planDigest: 'c'.repeat(64),
    targetBindingStrategy: 'zero-downtime',
    selectedProcesses: names,
    actions: Object.fromEntries(names.map((name) => [name, 'reconcile'])),
    bindings: {},
    before: {},
    after: {},
    operations: [],
    temporaryProcesses: temporary,
    handoff: {
      mode: 'target-binding',
      previousShas: ['a'.repeat(40)],
      targetSha: sha,
      states: [
        'old-serving',
        'target-starting',
        'target-ready',
        'traffic-switched',
        'old-stopped',
      ],
    },
    activatedAt: new Date().toISOString(),
  });
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: temporary?.activation.attemptId ?? randomUUID(),
    invocationId: temporary ? temporary.activation.invocationId : randomUUID(),
    observation: temporaryIdentity,
    command: 'deploy',
    sha,
    previousSha: 'a'.repeat(40),
    currentSha: sha,
    status: 'verified',
    stage: 'verify',
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    finishedAt: new Date(Date.now() + 1000).toISOString(),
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
    processActivation,
    stages: [],
    cleanup: null,
    freshVerification: null,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    slowestCommands: [],
    gateCaches: [],
    buildCaches: [],
  });
}

export async function temporaryHistoryFixture(
  attempts: ReturnType<typeof temporaryAttempt>[],
) {
  const root = await roots('temporary-pm2-history-');
  const runtimeRoot = path.join(root, 'runtime');
  const attemptsRoot = path.join(runtimeRoot, 'state/runtime/attempts');
  const stateRoot = path.join(root, 'apps');
  await mkdir(attemptsRoot, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 1,
    deployments: [
      {
        identity: temporaryIdentity,
        repositoryId: 'example/temporary-proof',
        runtimeRoot,
        targets: [
          {
            kind: 'pm2',
            id: 'service',
            processName: 'service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 64, cpuPercent: 10 },
          },
        ],
        routes: [],
        releases: [],
        ownedSystemdTargets: [],
        registeredAt: new Date().toISOString(),
      },
    ],
  });
  const catalogFile = path.join(stateRoot, 'catalog.json');
  await writeFile(catalogFile, JSON.stringify(catalog));
  const store = async (attempt: ReturnType<typeof temporaryAttempt>) =>
    writeFile(
      path.join(attemptsRoot, `${attempt.sha}-${attempt.attemptId}.json`),
      JSON.stringify(attempt),
    );
  for (const attempt of attempts) await store(attempt);
  return { root, runtimeRoot, attemptsRoot, stateRoot, catalog, catalogFile, store };
}
