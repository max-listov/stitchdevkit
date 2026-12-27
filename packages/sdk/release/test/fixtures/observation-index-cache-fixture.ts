import { createHash, randomUUID } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import {
  writeReleaseAttempt,
  writeReleaseInvocationPointer,
} from '../../src/engine/attempt.ts';
import { ReleaseAttemptSchema } from '../../src/engine/outcome-schema.ts';
import { StageLog } from '../../src/engine/stage-log.ts';
import { HostAppsCatalogSchema } from '../../src/host-apps/contract.ts';
import { appendObservationEvent } from '../../src/node/observation/observation-journal.ts';
import {
  cursorOf,
  roots,
} from '../../src/node/observation/observation-journal-layout.ts';
import { observationSourceEvidence } from '../../src/node/observation/observation-source-evidence.ts';
import {
  digest,
  identityKey,
  indexFile,
  opaque,
} from '../../src/node/observation/release-identity.ts';
import {
  type IndexState,
  IndexStateSchema,
} from '../../src/node/observation/release-state-schema.ts';
import { writeNodeReleaseSourceArtifact } from '../../src/node/release/source-artifacts.ts';
import { ProcessActivationEvidenceSchema } from '../../src/process/process-activation.ts';
import { projectLifecycleEventFromAttempt } from '../../src/release/lifecycle-events.ts';
import { ReleaseLifecycleEventSchema } from '../../src/release/lifecycle-events-contract.ts';

export function makeObservationIdentity(
  projectId = 'cache-fixture-app',
): ReleaseObservationIdentity {
  return {
    schemaVersion: 1,
    projectId,
    deploymentId: 'primary',
    environment: 'production',
  };
}

function buildHeavyProcessActivation(sha: string, envValueBytes: number) {
  const selectedProcesses = ['proc-00', 'proc-01', 'proc-02', 'proc-03'];
  const padding = 'x'.repeat(envValueBytes);
  const releaseEnvironment = {
    STAGE_PAYLOAD_A: padding,
    STAGE_PAYLOAD_B: padding,
    STAGE_PAYLOAD_C: padding,
    STAGE_PAYLOAD_D: padding,
  };
  const actions: Record<string, 'reconcile'> = {};
  const decisions: Record<string, { action: 'reconcile'; reason: 'definition-drift' }> =
    {};
  const bindings: Record<
    string,
    {
      sha: string;
      releaseRoot: string;
      outputs: Record<string, string>;
      releaseEnvironment: Record<string, string>;
    }
  > = {};
  const snapshots: Record<
    string,
    {
      pid: number;
      restartCount: number;
      startedAt: number;
      status: string;
      cwd: string;
      executable: string;
      releaseSha: string;
      releaseRoot: string;
      releaseEnvironment: Record<string, string>;
      definitionCanonical: boolean;
    }
  > = {};
  const releaseRoot = `/srv/example/releases/${sha}`;
  for (const [index, name] of selectedProcesses.entries()) {
    actions[name] = 'reconcile';
    decisions[name] = { action: 'reconcile', reason: 'definition-drift' };
    bindings[name] = {
      sha,
      releaseRoot,
      outputs: { 'dist/server.js': 'b'.repeat(64) },
      releaseEnvironment,
    };
    snapshots[name] = {
      pid: 1000 + index,
      restartCount: 0,
      startedAt: 1_780_000_000_000,
      status: 'online',
      cwd: releaseRoot,
      executable: '/usr/local/bin/bun',
      releaseSha: sha,
      releaseRoot,
      releaseEnvironment: { STAGE_SNAPSHOT: padding },
      definitionCanonical: true,
    };
  }
  return ProcessActivationEvidenceSchema.parse({
    schemaVersion: 1,
    planDigest: 'a'.repeat(64),
    targetBindingStrategy: 'disruptive',
    selectedProcesses,
    actions,
    decisions,
    bindings,
    before: snapshots,
    after: snapshots,
    operations: [],
    activatedAt: '2026-10-10T10:00:00.000Z',
  });
}

export function makeLifecycleEvent(
  identity: ReleaseObservationIdentity,
  ordinal: number,
  envValueBytes = 0,
) {
  const sha = String(ordinal).padStart(40, '0');
  return ReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${createHash('sha256').update(`${identity.projectId}-${ordinal}`).digest('hex')}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: new Date(1_780_000_000_000 + ordinal * 1000).toISOString(),
    observation: identity,
    invocationId: `10000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`,
    attemptId: null,
    sha,
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'production',
      state: 'verified',
      operatorStage: null,
      productionStage: 'verify',
      transitionOrdinal: ordinal,
      evidence: { kind: 'result', path: null },
      logArtifact: null,
      processActivation:
        envValueBytes > 0 ? buildHeavyProcessActivation(sha, envValueBytes) : null,
    },
  });
}

export async function writeObservationCatalog(
  catalogFile: string,
  revision: number,
  deployments: { identity: ReleaseObservationIdentity; runtimeRoot: string }[],
) {
  await writeFile(
    catalogFile,
    `${JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision,
        deployments: deployments.map((deployment) => ({
          identity: deployment.identity,
          runtimeRoot: deployment.runtimeRoot,
          targets: [],
          routes: [],
          releases: [],
          ownedSystemdTargets: [],
          registeredAt: '2026-10-10T10:00:00.000Z',
        })),
      }),
    )}\n`,
  );
}

export async function createLargeSyntheticIndexFixture(input: {
  root: string;
  recordCount: number;
  envValueBytes: number;
}) {
  const { root, recordCount, envValueBytes } = input;
  const stateRoot = path.join(root, 'node-state');
  const catalogFile = path.join(root, 'catalog.json');
  const runtimeRoot = path.join(root, 'heavy-app');
  const identity = makeObservationIdentity('heavy-app');
  const layout = roots(runtimeRoot);
  await mkdir(layout.entries, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    layout.retention,
    `${canonicalJson({
      schemaVersion: 1,
      discardedThrough: recordCount - 1,
      updatedAt: '2026-10-10T10:00:00.000Z',
    })}\n`,
  );
  await writeObservationCatalog(catalogFile, 1, [{ identity, runtimeRoot }]);

  const heavyActivation = buildHeavyProcessActivation('1'.repeat(40), envValueBytes);
  const records: IndexState['records'] = [];
  const artifactWrites: Promise<unknown>[] = [];
  let lastRawSourceRecord: Record<string, unknown> | null = null;
  for (let ordinal = 1; ordinal <= recordCount; ordinal += 1) {
    const ownerCursor = cursorOf(ordinal);
    const source = ReleaseLifecycleEventSchema.parse({
      eventId: `release-lifecycle-${createHash('sha256').update(`heavy-${ordinal}`).digest('hex')}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: new Date(1_780_000_000_000 + ordinal * 1000).toISOString(),
      observation: identity,
      invocationId: `20000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`,
      attemptId: null,
      sha: '1'.repeat(40),
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'production',
        state: 'verified',
        operatorStage: null,
        productionStage: 'verify',
        transitionOrdinal: ordinal,
        evidence: { kind: 'result', path: null },
        logArtifact: null,
        processActivation: heavyActivation,
      },
    });
    const dedupeKey = digest({ identity, eventId: source.eventId });
    const cursor = opaque('nro1', { sequence: ordinal, dedupeKey });
    records.push({
      kind: 'event',
      dedupeKey,
      runtimeRoot,
      event: {
        schema: 'node-release-observation-event/v1',
        sequence: ordinal,
        cursor,
        identity,
        ownerCursor,
        eventId: source.eventId,
        invocationId: source.invocationId,
        attemptId: null,
        sha: source.sha,
        event: source,
        receiptReference: null,
        logReference: null,
      },
    });
    const rawSourceRecord = { ...source, schemaVersion: 1, cursor: ownerCursor };
    if (ordinal === recordCount) lastRawSourceRecord = rawSourceRecord;
    artifactWrites.push(
      writeNodeReleaseSourceArtifact(stateRoot, dedupeKey, {
        status: 'available',
        source: observationSourceEvidence(rawSourceRecord),
        acceptedProjectionDigest: digest(source),
        provenance: 'captured',
      }),
    );
    if (artifactWrites.length >= 64) {
      await Promise.all(artifactWrites.splice(0));
    }
  }
  if (artifactWrites.length > 0) await Promise.all(artifactWrites);
  if (lastRawSourceRecord) {
    await writeFile(
      path.join(layout.entries, `${cursorOf(recordCount)}.json`),
      `${canonicalJson(lastRawSourceRecord)}\n`,
    );
  }

  const state = IndexStateSchema.parse({
    schema: 'node-release-observation-index/v1',
    sequence: recordCount,
    records,
    checkpoints: {
      [identityKey(identity)]: {
        identity,
        runtimeRoot,
        ownerCursor: cursorOf(recordCount),
        active: true,
        accepted: false,
      },
    },
    expiredCursors: [],
    expiredReferences: [],
    logCursors: {},
    liveLogCursors: {},
    duplicates: 0,
  });
  await writeFile(indexFile(stateRoot), `${JSON.stringify(state)}\n`);
  const diskSize = (await stat(indexFile(stateRoot))).size;
  const lastRecord = records.at(-1);
  if (lastRecord?.kind !== 'event') throw new Error('missing last event');
  return {
    stateRoot,
    catalogFile,
    runtimeRoot,
    identity,
    diskSize,
    lastCursor: lastRecord.event.cursor,
  };
}

export async function createLiveLogCacheFixture(root: string) {
  const runtimeRoot = path.join(root, 'runtime');
  const attemptsRoot = path.join(runtimeRoot, 'state/runtime/attempts');
  const invocationsRoot = path.join(runtimeRoot, 'state/runtime/invocations');
  const stateRoot = path.join(root, 'node-state');
  const catalogFile = path.join(root, 'catalog.json');
  const identity = makeObservationIdentity('live-log-cache');
  await mkdir(attemptsRoot, { recursive: true });
  await mkdir(invocationsRoot, { recursive: true });
  const attempt = ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: randomUUID(),
    invocationId: randomUUID(),
    observation: identity,
    command: 'deploy',
    sha: 'a'.repeat(40),
    previousSha: null,
    currentSha: null,
    status: 'running',
    stage: 'build',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    transitionAt: new Date().toISOString(),
    transitionOrdinal: 1,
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
    processActivation: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    slowestCommands: [],
    gateCaches: [],
    buildCaches: [],
  });
  const stem = `${attempt.sha}-${attempt.attemptId}`;
  await writeReleaseAttempt(
    {
      latest: path.join(runtimeRoot, 'state/last-release-attempt.json'),
      archive: path.join(attemptsRoot, `${stem}.json`),
    },
    attempt,
  );
  await writeReleaseInvocationPointer(
    path.join(invocationsRoot, `${attempt.invocationId}.json`),
    attempt,
  );
  const event = projectLifecycleEventFromAttempt(attempt);
  if (!event?.payload.liveLogReference) throw new Error('live reference missing');
  const reference = event.payload.liveLogReference;
  await appendObservationEvent(runtimeRoot, event);
  await writeObservationCatalog(catalogFile, 1, [{ identity, runtimeRoot }]);

  if (!attempt.invocationId) throw new Error('invocationId missing');
  const log = new StageLog(path.join(attemptsRoot, `${stem}.log.jsonl`), [], {
    invocationId: attempt.invocationId,
    attemptId: attempt.attemptId,
    sha: attempt.sha,
  });
  log.stageStarted('build', 'Build', 1);
  await log.flush();
  return { stateRoot, catalogFile, runtimeRoot, reference, log };
}
