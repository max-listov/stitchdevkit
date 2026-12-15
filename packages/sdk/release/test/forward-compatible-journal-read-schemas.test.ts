import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProcessInstanceSchema } from 'stitchkit/primitives';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { type Actor, ActorSchema, parseActorSpec } from '../../src/actor.ts';
import { canonicalDigestPure } from '../../src/canonical-digest-pure.ts';
import { resolveActor } from '../src/actor/resolve.ts';
import {
  type ReleaseObservationIdentity,
  type ReleasePublicationIdentity,
  ReleasePublicationIdentitySchema,
} from '../src/contract/observation.ts';
import {
  ApplicationLifecycleBoundarySchema,
  ApplicationStopReadyEventSchema,
  ApplicationStopReadyInputSchema,
} from '../src/managed-application/application-stop-ready-contract.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { observationSourceEvidence } from '../src/node/observation/observation-source-evidence.ts';
import {
  NodeReleaseLogReadResultSchema,
  NodeReleaseObservationEventSchema,
  NodeReleaseObservationPageSchema,
  NodeReleaseObservationReadInputSchema,
  NodeReleaseReceiptReadResultSchema,
} from '../src/node/observation/release-contract.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { parseObservationIndexDocument } from '../src/node/observation/release-state.ts';
import {
  projectObservationSourceRecord,
  verifyNodeSourceEvidence,
} from '../src/node/observation/source-evidence-verification.ts';
import {
  NodeReleaseLiveLogReadInputSchema,
  NodeReleaseLogReadInputSchema,
  NodeReleaseReceiptReadInputSchema,
} from '../src/node/read/read-inputs.ts';
import {
  ResidentNodeReadResponseSchema,
  ResidentNodeReadWireResponseSchema,
} from '../src/node/resident/node-read-contract.ts';
import { ProcessActivationEvidenceSchema } from '../src/process/process-activation.ts';
import {
  ActivationSetIdentitySchema,
  createActivationSetIdentity,
  ProcessStartTimeSchema,
  processSnapshotEpochStartMs,
  ReleaseProcessSnapshotSchema,
} from '../src/process/process-binding.ts';
import { ProductReleaseDeclarationSchema } from '../src/product/product-release-contract.ts';
import {
  PublicationCandidateDeclarationSchema,
  PublicationObserverConfigSchema,
} from '../src/publication/candidate-contract.ts';
import {
  readPublicationCandidateCheckpoint,
  readPublicationDiscoveryAttempt,
  writePublicationCandidateCheckpoint,
} from '../src/publication/candidate-storage.ts';
import { publicationEvent } from '../src/publication/observation.ts';
import {
  PublicationRunSearchSchema,
  PublicationRunsPageSchema,
  ReleasePublicationEventPayloadSchema,
  ReleasePublicationEventSchema,
} from '../src/publication/observation-contract.ts';
import {
  findPublicationRuns,
  readPublicationRuns,
} from '../src/publication/runs-read.ts';
import {
  type ReleaseContent,
  ReleaseContentDeclarationSchema,
  ReleaseContentSchema,
} from '../src/release/content-contract.ts';
import { ReleaseIdentitySchema } from '../src/release/identity.ts';
import {
  ReleaseIntentDeclarationSchema,
  sealReleaseIntentDeclaration,
} from '../src/release/intent-evidence.ts';
import {
  ReleaseLifecycleEventSchema,
  StrictReleaseLifecycleEventSchema,
} from '../src/release/lifecycle-events-contract.ts';
import { NodeReleaseLiveLogReadResultSchema } from '../src/release/live-log-contract.ts';
import { ReleaseLogArtifactReadInputSchema } from '../src/release/log-artifact-contract.ts';
import { type ReleaseUnit, ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import {
  ReleaseVerifiedEventV4Schema,
  StrictReleaseVerifiedEventV4Schema,
} from '../src/release/verified-release-event-contract.ts';
import { VerifiedReleaseReceiptReadInputSchema } from '../src/release/verified-release-receipt-contract.ts';
import { RuntimeGenerationSchema } from '../src/runtime/generation-contract.ts';

const tempRoot = temporaryRoots();

const SHA = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);
const INVOCATION_ID = '10000000-0000-4000-8000-000000000001';
const ATTEMPT_ID = '20000000-0000-4000-8000-000000000002';
const NOW = '2026-12-06T07:00:00.000Z';

const PUB_IDENTITY: ReleasePublicationIdentity = {
  schemaVersion: 1,
  kind: 'publication',
  projectId: 'example-lib',
  registry: 'npm',
  packageName: 'example-lib',
};

const DEPLOY_IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-app',
  deploymentId: 'primary',
  environment: 'production',
};

function sampleUnit(): ReleaseUnit {
  return {
    id: 'example-lib',
    kind: 'package',
    manifest: 'package.json',
    tagPrefix: 'v',
    changelog: 'CHANGELOG.md',
    shippingPaths: ['src'],
    targets: ['npm'],
    members: [],
    zeroMajorBreaking: 'minor',
  };
}

function sampleDeclaredReleaseContent(): Extract<ReleaseContent, { status: 'declared' }> {
  return {
    status: 'declared',
    schema: 'release-content/v1',
    repositoryId: 'example/example-lib',
    sha: SHA,
    units: [
      {
        unit: sampleUnit(),
        version: '0.2.0',
        manifest: { path: 'package.json', sha256: DIGEST, bytes: 120 },
        changelog: { path: 'CHANGELOG.md', sha256: DIGEST, bytes: 240 },
        summary: 'Forward compatible journal read schemas.',
        notes: {
          status: 'declared',
          text: 'Forward compatible journal read schemas.\n\n### Fixed\n\n- Tolerate future fields.',
        },
      },
    ],
  };
}

function samplePublicationRecord(overrides: Record<string, unknown> = {}) {
  const base = publicationEvent({
    run: {
      identity: PUB_IDENTITY,
      invocationId: INVOCATION_ID,
      sha: SHA,
      version: '0.2.0',
      tag: 'v0.2.0',
      plannedStages: ['gate', 'publish'],
      actor: {
        kind: 'agent',
        harness: 'CLI',
        model: 'Model-X',
        address: 'node/session-1',
        title: 'Session',
      },
      attemptNumber: 1,
      releaseContent: sampleDeclaredReleaseContent(),
      evidence: {
        ci: 'https://example.invalid/ci/1',
        release: 'https://example.invalid/releases/v0.2.0',
      },
    },
    transition: {
      stage: 'publish',
      state: 'verified',
      transitionOrdinal: 2,
      occurredAt: NOW,
      durationMs: 1200,
    },
  });
  return { ...base, ...overrides };
}

describe('forward-compatible publication journal and page read schemas', () => {
  test('readPublicationRuns({ strict: true }) and findPublicationRuns({ strict: true }) accept unknown additive fields within schemaVersion 1 and strip them', async () => {
    const root = await tempRoot('pub-forward-compat-');
    const event = samplePublicationRecord();
    const declaredContent = sampleDeclaredReleaseContent();
    const futureEvent = {
      ...event,
      observation: {
        ...event.observation,
        futureIdentityHint: 'v-next',
      },
      payload: {
        ...event.payload,
        futurePayloadField: { enabled: true },
        actor: {
          ...event.payload.actor,
          futureActorMeta: 'extra-meta',
        },
        evidence: {
          ...event.payload.evidence,
          futureEvidenceLink: 'https://example.invalid/future',
        },
        releaseContent: {
          ...declaredContent,
          futureContentMeta: 123,
          units: [
            {
              ...declaredContent.units[0],
              futureUnitContentField: 'added-in-future',
              unit: {
                ...declaredContent.units[0]?.unit,
                futureUnitField: true,
              },
              manifest: {
                ...declaredContent.units[0]?.manifest,
                futureFileFlag: true,
              },
              notes: {
                ...declaredContent.units[0]?.notes,
                futureNotesFormat: 'markdown',
              },
            },
          ],
        },
      },
    };
    await appendObservationEvent(root, futureEvent);

    const page = await readPublicationRuns({ root, strict: true });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('expected ok publication page');
    expect(page.runs).toHaveLength(1);
    const run = page.runs[0];
    if (!run) throw new Error('expected publication run');
    expect(run.version).toBe('0.2.0');
    expect(run.actor).toEqual({
      kind: 'agent',
      harness: 'CLI',
      model: 'Model-X',
      address: 'node/session-1',
      title: 'Session',
    });
    expect('futureIdentityHint' in run.identity).toBe(false);
    expect('futureActorMeta' in (run.actor ?? {})).toBe(false);
    expect('futureEvidenceLink' in run.evidence).toBe(false);
    expect(run.releaseContent?.status).toBe('declared');
    if (run.releaseContent?.status === 'declared') {
      expect('futureContentMeta' in run.releaseContent).toBe(false);
      const unitEntry = run.releaseContent.units[0];
      expect(unitEntry?.summary).toBe('Forward compatible journal read schemas.');
      expect('futureUnitContentField' in (unitEntry ?? {})).toBe(false);
      expect('futureUnitField' in (unitEntry?.unit ?? {})).toBe(false);
    }

    const search = await findPublicationRuns({ root, version: '0.2.0', strict: true });
    expect(search.runs).toHaveLength(1);
    expect(search.runs[0]?.version).toBe('0.2.0');
  });

  test('PublicationRunsPageSchema and PublicationRunSearchSchema tolerate unknown additive fields on pages, runs, timing and stages', () => {
    const ownerCursor = 'v1-00000000000000000001';
    const okPage = PublicationRunsPageSchema.parse({
      status: 'ok',
      schema: 'publication-runs/v2',
      futurePageField: 'ignored',
      nextCursor: ownerCursor,
      recordsRead: 1,
      complete: true,
      runs: [
        {
          identity: { ...PUB_IDENTITY, futureIdField: 1 },
          invocationId: INVOCATION_ID,
          sha: SHA,
          version: '0.2.0',
          tag: 'v0.2.0',
          plannedStages: ['gate', 'publish'],
          state: 'verified',
          stage: 'publish',
          startedAt: NOW,
          updatedAt: NOW,
          durationMs: 1200,
          timing: {
            scope: 'full-pipeline',
            deployMs: null,
            gateMs: 400,
            buildMs: 200,
            publishMs: 600,
            totalMs: 1200,
            futureTimingMetric: 7,
          },
          actor: { kind: 'human', name: 'Operator', futureRole: 'owner' },
          attemptNumber: 2,
          evidence: { ci: null, release: null, coordination: null, futureKey: true },
          stages: [
            {
              eventId: `release-publication-${DIGEST}`,
              transitionOrdinal: 2,
              ownerCursor,
              stage: 'publish',
              state: 'verified',
              occurredAt: NOW,
              durationMs: 1200,
              futureStageMetric: 'ok',
            },
          ],
          futureRunField: 'strip-me',
        },
      ],
    });
    expect(okPage.status).toBe('ok');
    if (okPage.status === 'ok') {
      expect('futurePageField' in okPage).toBe(false);
      expect('futureRunField' in (okPage.runs[0] ?? {})).toBe(false);
      expect('futureTimingMetric' in (okPage.runs[0]?.timing ?? {})).toBe(false);
      expect('futureStageMetric' in (okPage.runs[0]?.stages[0] ?? {})).toBe(false);
    }

    for (const nonOk of [
      {
        status: 'expired-cursor',
        schema: 'publication-runs/v2',
        firstAvailableCursor: ownerCursor,
        futureField: 1,
      },
      {
        status: 'cursor-reset',
        schema: 'publication-runs/v2',
        reason: 'anchor-changed',
        headCursor: ownerCursor,
        firstAvailableCursor: ownerCursor,
        futureField: 2,
      },
      {
        status: 'oversized',
        schema: 'publication-runs/v2',
        maxBytes: 256,
        observedBytes: 512,
        cursor: ownerCursor,
        futureField: 3,
      },
    ]) {
      const parsed = PublicationRunsPageSchema.parse(nonOk);
      expect('futureField' in parsed).toBe(false);
    }

    const search = PublicationRunSearchSchema.parse({
      status: 'ok',
      schema: 'publication-run-search/v2',
      runs: [],
      recordsRead: 0,
      complete: true,
      nextCursor: null,
      futureSearchMeta: 'x',
    });
    expect('futureSearchMeta' in search).toBe(false);
  });

  test('readPublicationCandidateCheckpoint and readPublicationDiscoveryAttempt tolerate unknown additive fields on disk', async () => {
    const root = await tempRoot('pub-checkpoint-forward-');
    const coordinationDir = path.join(root, 'coordination');
    await mkdir(coordinationDir, { recursive: true });
    const policy = {
      schema: 'publication-observer-policy/v1',
      id: 'example-stable',
      provider: 'github',
      publicationAuthority: 'provider-registry',
      repository: 'example/example-lib',
      ciWorkflow: 'ci.yml',
      publicationWorkflow: 'release.yml',
      pollIntervalMs: 10_000,
      staleAfterMs: 60_000,
      maxBackoffMs: 300_000,
      futurePolicyField: true,
    };
    const emptyAuthority = {
      state: 'unknown',
      runId: null,
      attempt: null,
      url: null,
      eventAt: null,
      jobs: [],
      supersededRuns: [],
      siblingRuns: [],
      laterRuns: [],
      priorAttempts: [],
      futureAuthorityField: 'new',
    };
    await writeFile(
      path.join(coordinationDir, 'example-stable.json'),
      JSON.stringify({
        schema: 'publication-candidate-checkpoint/v1',
        declaration: {
          schema: 'publication-candidate/v1',
          observerId: 'example-stable',
          identity: { ...PUB_IDENTITY, futureIdentityKey: 1 },
          invocationId: INVOCATION_ID,
          sha: SHA,
          version: '0.2.0',
          tag: 'v0.2.0',
          policy,
          declaredAt: NOW,
          futureDeclarationField: 'new',
        },
        intentDigest: DIGEST,
        coordination: {
          writtenByVersion: '0.999.0',
          schema: 'publication-coordination/v1',
          intentDigest: DIGEST,
          policyId: 'example-stable',
          ci: emptyAuthority,
          publication: emptyAuthority,
          registry: {
            state: 'absent',
            releaseId: null,
            url: null,
            eventAt: null,
            digest: null,
            futureRegistryField: 42,
          },
          health: {
            status: 'settled',
            observedAt: NOW,
            lastSuccessfulAt: NOW,
            staleAfterMs: 60_000,
            nextPollAt: null,
            consecutiveFailures: 0,
            detail: null,
            futureHealthField: 'ok',
          },
          futureCoordinationField: 'x',
        },
        lastTransitionKey: DIGEST,
        writtenByVersion: '0.999.0',
        updatedAt: NOW,
        futureCheckpointField: true,
      }),
    );
    await writeFile(
      path.join(coordinationDir, 'example-stable.discovery.json'),
      JSON.stringify({
        schema: 'publication-discovery-attempt/v1',
        writtenByVersion: '0.999.0',
        attemptedAt: NOW,
        futureDiscoveryField: 'x',
      }),
    );

    const checkpoint = await readPublicationCandidateCheckpoint({
      root,
      observerId: 'example-stable',
      now: NOW,
    });
    expect(checkpoint?.declaration.version).toBe('0.2.0');
    expect('futureCheckpointField' in (checkpoint ?? {})).toBe(false);
    expect('futureCoordinationField' in (checkpoint?.coordination ?? {})).toBe(false);

    const attemptedAt = await readPublicationDiscoveryAttempt({
      root,
      observerId: 'example-stable',
    });
    expect(attemptedAt).toBe(NOW);
  });
});

describe('forward-compatible deployment observation read schemas', () => {
  test('NodeReleaseObservationPageSchema, projectObservationSourceRecord and auxiliary read results accept unknown additive fields', () => {
    const nodeCursor = `nro1_${'a'.repeat(43)}`;
    const ownerCursor = 'v1-00000000000000000001';
    const rawLifecycle = {
      schemaVersion: 1,
      cursor: ownerCursor,
      eventId: `release-lifecycle-${DIGEST}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: NOW,
      observation: { ...DEPLOY_IDENTITY, futureObsField: 1 },
      invocationId: INVOCATION_ID,
      attemptId: ATTEMPT_ID,
      sha: SHA,
      payload: {
        schemaVersion: 1,
        releaseContent: {
          status: 'unavailable',
          reason: 'source-not-captured',
          futureUnavailableNote: 'x',
        },
        phase: 'production',
        state: 'verified',
        operatorStage: null,
        productionStage: 'verify',
        transitionOrdinal: 3,
        evidence: { kind: 'attempt', path: null, futureEvidenceKey: true },
        releaseIntent: { status: 'not-provided', futureIntentEnvelope: 1 },
        actor: { kind: 'unknown', futureActorField: true },
        migrations: {
          status: 'none',
          count: 0,
          names: [],
          futureMigrationField: 'v-next',
        },
        timing: {
          scope: 'deploy-only',
          deployMs: 500,
          gateMs: null,
          buildMs: null,
          publishMs: null,
          totalMs: 500,
          futureTimingField: 9,
        },
        rollback: {
          retainedAttemptId: ATTEMPT_ID,
          verification: 'verified',
          futureRollbackField: true,
        },
        futureLifecycleField: 'ok',
      },
    };
    const projectedLifecycle = projectObservationSourceRecord(rawLifecycle);
    expect(projectedLifecycle.success).toBe(true);
    if (!projectedLifecycle.success) throw new Error('expected lifecycle projection');
    expect('futureLifecycleField' in projectedLifecycle.data.payload).toBe(false);

    const rawVerified = {
      schemaVersion: 1,
      cursor: 'v1-00000000000000000002',
      eventId: `release-verified-${DIGEST}`,
      eventType: 'release.verified/v4',
      occurredAt: NOW,
      observation: DEPLOY_IDENTITY,
      invocationId: INVOCATION_ID,
      attemptId: ATTEMPT_ID,
      sha: SHA,
      payload: {
        schemaVersion: 4,
        receipt: {
          schemaVersion: 1,
          sha256: DIGEST,
          attemptId: ATTEMPT_ID,
          futureReceiptRefField: 'x',
        },
        previousSha: null,
        candidate: { digest: DIGEST, reused: false, futureCandidateField: true },
        verifiedAt: NOW,
        durationMs: 500,
        plannedStages: null,
        stages: [],
        availability: {
          status: 'not-measured',
          targetBindingStrategy: 'disruptive',
          interruptionMs: null,
          futureAvailabilityField: 1,
        },
        processActivation: null,
        servingDigest: null,
        publication: null,
        releaseIntent: { status: 'not-provided', futureIntentKey: true },
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        futureVerifiedField: 'v-next',
      },
    };
    const projectedVerified = projectObservationSourceRecord(rawVerified);
    expect(projectedVerified.success).toBe(true);
    if (!projectedVerified.success) throw new Error('expected verified projection');
    expect('futureVerifiedField' in projectedVerified.data.payload).toBe(false);

    const rawStopReady = {
      schemaVersion: 1,
      cursor: 'v1-00000000000000000003',
      eventId: `application-stop-ready-${DIGEST}`,
      eventType: 'application.stop-ready/v1',
      occurredAt: NOW,
      observation: DEPLOY_IDENTITY,
      invocationId: INVOCATION_ID,
      attemptId: ATTEMPT_ID,
      sha: SHA,
      payload: {
        schema: 'application-stop-ready-evidence/v1',
        status: 'not-applicable',
        reason: 'first-boot',
        durationMs: null,
        processName: 'web',
        role: 'web',
        termination: 'unknown',
        predecessor: null,
        successor: null,
        notices: [],
        futureStopReadyField: true,
      },
    };
    expect(projectObservationSourceRecord(rawStopReady).success).toBe(true);
    expect(ApplicationStopReadyEventSchema.safeParse(rawStopReady).success).toBe(true);

    const obsPage = NodeReleaseObservationPageSchema.parse({
      schema: 'node-release-observation-page/v1',
      status: 'ok',
      futurePageField: 'ok',
      notice: {
        kind: 'state-newer-than-reader',
        unknownKeys: ['writerVersion'],
        futureNoticeField: 1,
      },
      records: [
        {
          schema: 'node-release-observation-event/v1',
          sequence: 1,
          cursor: nodeCursor,
          identity: DEPLOY_IDENTITY,
          ownerCursor,
          eventId: projectedLifecycle.data.eventId,
          invocationId: INVOCATION_ID,
          attemptId: ATTEMPT_ID,
          sha: SHA,
          event: projectedLifecycle.data,
          receiptReference: null,
          logReference: null,
          futureEventRecordField: true,
        },
      ],
      byteLength: 100,
      nextCursor: nodeCursor,
    });
    expect(obsPage.status).toBe('ok');
    expect('futurePageField' in obsPage).toBe(false);

    expect(
      NodeReleaseObservationEventSchema.safeParse({
        schema: 'node-release-observation-event/v1',
        sequence: 2,
        cursor: nodeCursor,
        identity: DEPLOY_IDENTITY,
        ownerCursor: 'v1-00000000000000000002',
        eventId: projectedVerified.data.eventId,
        invocationId: INVOCATION_ID,
        attemptId: ATTEMPT_ID,
        sha: SHA,
        event: projectedVerified.data,
        receiptReference: null,
        logReference: null,
        futureField: 1,
      }).success,
    ).toBe(true);

    expect(
      NodeReleaseReceiptReadResultSchema.safeParse({
        schema: 'node-release-receipt-read/v1',
        status: 'unknown-reference',
        futureField: 1,
      }).success,
    ).toBe(true);
    expect(
      NodeReleaseLogReadResultSchema.safeParse({
        schema: 'node-release-log-read/v1',
        status: 'unknown-reference',
        futureField: 1,
      }).success,
    ).toBe(true);
    expect(
      NodeReleaseLiveLogReadResultSchema.safeParse({
        schema: 'node-release-log-follow/v1',
        status: 'unavailable',
        reference: `rlf1_${'a'.repeat(43)}`,
        reason: 'source-unavailable',
        futureField: 1,
      }).success,
    ).toBe(true);

    // Process start-time and epoch-start evidence inside read-side events strip additive keys.
    const parsedStartTime = ProcessStartTimeSchema.parse({
      status: 'known',
      value: 1_700_000_000_000,
      domain: 'unix-epoch',
      unit: 'milliseconds',
      futureClockSource: 'kernel-v2',
    });
    expect('futureClockSource' in parsedStartTime).toBe(false);

    const parsedSnapshot = ReleaseProcessSnapshotSchema.parse({
      pid: 1234,
      status: 'online',
      cwd: '/srv/app/releases/a',
      executable: '/usr/local/bin/bun',
      releaseSha: SHA,
      releaseRoot: '/srv/app/releases/a',
      definitionCanonical: true,
      restartCount: 0,
      startedAt: 1_700_000_000_000,
      startTime: {
        status: 'known',
        value: 1_700_000_000_000,
        domain: 'unix-epoch',
        unit: 'milliseconds',
        futureStartClock: 'kernel-v2',
      },
      epochStart: {
        status: 'known',
        milliseconds: 1_700_000_000_000,
        source: 'systemd-exec-main-start-timestamp',
        futureEpochDetail: 'v2',
      },
      futureSnapshotField: true,
    });
    expect('futureSnapshotField' in parsedSnapshot).toBe(false);
    expect(
      parsedSnapshot.startTime && 'futureStartClock' in parsedSnapshot.startTime,
    ).toBe(false);
    expect(
      parsedSnapshot.epochStart && 'futureEpochDetail' in parsedSnapshot.epochStart,
    ).toBe(false);

    const parsedBoundary = ApplicationLifecycleBoundarySchema.parse({
      schema: 'application-lifecycle-boundary/v1',
      kind: 'ready',
      invocationId: INVOCATION_ID,
      attemptId: ATTEMPT_ID,
      applicationId: 'app',
      processName: 'api',
      role: 'api',
      releaseSha: SHA,
      declarationSha256: DIGEST,
      passportSha256: DIGEST,
      runtimeManifestSha256: DIGEST,
      epoch: {
        id: 'epoch-1',
        pid: 1234,
        startTime: {
          status: 'known',
          value: 1_700_000_000_000,
          domain: 'unix-epoch',
          unit: 'milliseconds',
          futureEpochClock: true,
        },
        futureEpochMeta: 'v2',
      },
      clock: {
        domain: 'host-monotonic/v1',
        bootId: ATTEMPT_ID,
        milliseconds: 500,
        futureClockField: 1,
      },
      occurredAt: NOW,
      source: {
        kind: 'application-attestation',
        producerId: 'app-api',
        futureSourceField: 'v2',
      },
      futureBoundaryField: true,
    });
    expect('futureBoundaryField' in parsedBoundary).toBe(false);
    expect('futureEpochClock' in parsedBoundary.epoch.startTime).toBe(false);
  });
});

describe('negative controls: fail-closed read corruption, strict writes and sealed boundaries', () => {
  test('readPublicationRuns({ strict: true }) refuses corrupt JSON, unsupported eventType, unknown schemaVersion, wrong field types and identity mismatch', async () => {
    const corruptRoot = await tempRoot('pub-corrupt-json-');
    const entriesDir = path.join(corruptRoot, 'state/runtime/observation/entries');
    await mkdir(entriesDir, { recursive: true });
    await writeFile(path.join(entriesDir, 'v1-00000000000000000001.json'), '{not-json');
    await expect(
      readPublicationRuns({ root: corruptRoot, strict: true }),
    ).rejects.toThrow('unreadable');

    const v2Root = await tempRoot('pub-unsupported-v2-');
    await appendObservationEvent(v2Root, {
      ...samplePublicationRecord(),
      eventType: 'release.publication/v2',
    });
    await expect(readPublicationRuns({ root: v2Root, strict: true })).rejects.toThrow(
      'unsupported',
    );

    const schemaV2Root = await tempRoot('pub-schema-v2-');
    const baseEvent = samplePublicationRecord();
    await appendObservationEvent(schemaV2Root, {
      ...baseEvent,
      payload: { ...baseEvent.payload, schemaVersion: 2 },
    });
    await expect(
      readPublicationRuns({ root: schemaV2Root, strict: true }),
    ).rejects.toThrow('invalid');
    expect(
      ReleasePublicationEventPayloadSchema.safeParse({
        ...baseEvent.payload,
        schemaVersion: 2,
      }).success,
    ).toBe(false);

    const wrongTypeRoot = await tempRoot('pub-wrong-type-');
    await appendObservationEvent(wrongTypeRoot, {
      ...baseEvent,
      payload: { ...baseEvent.payload, attemptNumber: 'not-a-number' },
    });
    await expect(
      readPublicationRuns({ root: wrongTypeRoot, strict: true }),
    ).rejects.toThrow('invalid');
    expect(
      ReleasePublicationEventSchema.safeParse({
        ...baseEvent,
        payload: { ...baseEvent.payload, durationMs: -5 },
      }).success,
    ).toBe(false);
    expect(
      ActorSchema.safeParse({
        kind: 'agent',
        harness: 42,
        model: null,
        address: null,
        title: null,
      }).success,
    ).toBe(false);

    const mismatchRoot = await tempRoot('pub-identity-mismatch-');
    const badContent = {
      ...sampleDeclaredReleaseContent(),
      sha: 'f'.repeat(40),
    };
    await appendObservationEvent(mismatchRoot, {
      ...baseEvent,
      payload: { ...baseEvent.payload, releaseContent: badContent },
    });
    await expect(
      readPublicationRuns({ root: mismatchRoot, strict: true }),
    ).rejects.toThrow('release-content-identity-mismatch');
    expect(
      ReleasePublicationEventSchema.safeParse({
        ...baseEvent,
        payload: { ...baseEvent.payload, releaseContent: badContent },
      }).success,
    ).toBe(false);
    expect(
      ReleaseContentSchema.safeParse({
        status: 'declared',
        schema: 'release-content/v2',
        repositoryId: 'example/example-lib',
        sha: SHA,
        units: [],
      }).success,
    ).toBe(false);
    expect(
      ReleaseLifecycleEventSchema.safeParse({
        eventId: `release-lifecycle-${DIGEST}`,
        eventType: 'release.lifecycle/v1',
        occurredAt: NOW,
        observation: DEPLOY_IDENTITY,
        invocationId: INVOCATION_ID,
        attemptId: null,
        sha: SHA,
        payload: { schemaVersion: 2 },
      }).success,
    ).toBe(false);
    expect(
      ReleaseVerifiedEventV4Schema.safeParse({
        eventId: `release-verified-${DIGEST}`,
        eventType: 'release.verified/v4',
        occurredAt: NOW,
        observation: DEPLOY_IDENTITY,
        invocationId: INVOCATION_ID,
        attemptId: ATTEMPT_ID,
        sha: SHA,
        payload: { schemaVersion: 5 },
      }).success,
    ).toBe(false);
  });

  test('producer write paths, declarations, read inputs, digest-sealed structures, parity-pinned process instance, and IndexStateSchema remain strict', async () => {
    // 1. Producer writes reject unknown keys
    const identityWithExtra = { ...PUB_IDENTITY, typoKey: true };
    expect(() =>
      publicationEvent({
        run: {
          identity: identityWithExtra,
          invocationId: INVOCATION_ID,
          sha: SHA,
          version: '0.2.0',
          plannedStages: ['publish'],
        },
        transition: {
          stage: 'publish',
          state: 'running',
          transitionOrdinal: 1,
          occurredAt: NOW,
        },
      }),
    ).toThrow();
    expect(ReleasePublicationIdentitySchema.safeParse(identityWithExtra).success).toBe(
      true,
    );

    const actorWithExtra: Actor & { typoKey: boolean } = {
      kind: 'human',
      name: 'Dev',
      typoKey: true,
    };
    expect(() =>
      publicationEvent({
        run: {
          identity: PUB_IDENTITY,
          invocationId: INVOCATION_ID,
          sha: SHA,
          version: '0.2.0',
          plannedStages: ['publish'],
          actor: actorWithExtra,
        },
        transition: {
          stage: 'publish',
          state: 'running',
          transitionOrdinal: 1,
          occurredAt: NOW,
        },
      }),
    ).toThrow();
    expect(() => parseActorSpec(JSON.stringify(actorWithExtra))).toThrow();
    expect(() => resolveActor({ explicit: actorWithExtra })).toThrow();
    const checkpointRoot = await tempRoot('strict-checkpoint-write-');
    const emptyAuthority: Parameters<
      typeof writePublicationCandidateCheckpoint
    >[1]['coordination']['ci'] = {
      state: 'unknown',
      runId: null,
      attempt: null,
      url: null,
      eventAt: null,
      jobs: [],
      supersededRuns: [],
      siblingRuns: [],
      laterRuns: [],
      priorAttempts: [],
    };
    const validCheckpoint: Parameters<typeof writePublicationCandidateCheckpoint>[1] = {
      schema: 'publication-candidate-checkpoint/v1',
      declaration: {
        schema: 'publication-candidate/v1',
        observerId: 'example-stable',
        identity: PUB_IDENTITY,
        invocationId: INVOCATION_ID,
        sha: SHA,
        version: '0.2.0',
        tag: 'v0.2.0',
        policy: {
          schema: 'publication-observer-policy/v1',
          id: 'example-stable',
          provider: 'github',
          publicationAuthority: 'provider-registry',
          repository: 'example/example-lib',
          ciWorkflow: 'ci.yml',
          publicationWorkflow: 'release.yml',
          pollIntervalMs: 15_000,
          staleAfterMs: 300_000,
          maxBackoffMs: 60_000,
        },
        declaredAt: NOW,
      },
      intentDigest: DIGEST,
      coordination: {
        writtenByVersion: '0.305.0',
        schema: 'publication-coordination/v1',
        intentDigest: DIGEST,
        policyId: 'example-stable',
        ci: emptyAuthority,
        publication: emptyAuthority,
        registry: {
          state: 'absent',
          releaseId: null,
          url: null,
          eventAt: null,
          digest: null,
        },
        health: {
          status: 'settled',
          observedAt: NOW,
          lastSuccessfulAt: NOW,
          staleAfterMs: 60_000,
          nextPollAt: null,
          consecutiveFailures: 0,
          detail: null,
        },
      },
      lastTransitionKey: DIGEST,
      writtenByVersion: '0.305.0',
      updatedAt: NOW,
    };
    const checkpointWithExtra: Parameters<
      typeof writePublicationCandidateCheckpoint
    >[1] & {
      typoCheckpointField: boolean;
    } = {
      ...validCheckpoint,
      typoCheckpointField: true,
    };
    await expect(
      writePublicationCandidateCheckpoint(checkpointRoot, checkpointWithExtra),
    ).rejects.toThrow();

    // 2. Authored declarations & request inputs remain strict
    expect(ReleaseUnitSchema.safeParse({ ...sampleUnit(), extra: true }).success).toBe(
      false,
    );
    expect(
      ReleaseContentDeclarationSchema.safeParse({
        units: [sampleUnit()],
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      ProductReleaseDeclarationSchema.safeParse({
        unit: sampleUnit(),
        registryFile: '/tmp/registry.json',
        target: 'npm',
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      PublicationObserverConfigSchema.safeParse({
        schema: 'publication-observers/v1',
        observers: [],
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      PublicationCandidateDeclarationSchema.safeParse({
        schema: 'publication-candidate/v1',
        observerId: 'example-stable',
        identity: PUB_IDENTITY,
        invocationId: INVOCATION_ID,
        sha: SHA,
        version: '0.2.0',
        tag: 'v0.2.0',
        policy: {
          schema: 'publication-observer-policy/v1',
          id: 'example-stable',
          provider: 'github',
          publicationAuthority: 'provider-registry',
          repository: 'example/example-lib',
          ciWorkflow: 'ci.yml',
          publicationWorkflow: 'release.yml',
          pollIntervalMs: 15_000,
          staleAfterMs: 300_000,
          maxBackoffMs: 60_000,
        },
        declaredAt: NOW,
        extra: true,
      }).success,
    ).toBe(false);
    expect(NodeReleaseObservationReadInputSchema.safeParse({ extra: true }).success).toBe(
      false,
    );
    expect(
      NodeReleaseReceiptReadInputSchema.safeParse({
        reference: `nrr1_${'a'.repeat(43)}`,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      NodeReleaseLogReadInputSchema.safeParse({
        reference: `nrl1_${'a'.repeat(43)}`,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      NodeReleaseLiveLogReadInputSchema.safeParse({
        reference: `rlf1_${'a'.repeat(43)}`,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      VerifiedReleaseReceiptReadInputSchema.safeParse({
        cursor: 'v1-00000000000000000001',
        sha256: DIGEST,
        attemptId: ATTEMPT_ID,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      ReleaseLogArtifactReadInputSchema.safeParse({
        cursor: 'v1-00000000000000000001',
        sha256: DIGEST,
        attemptId: ATTEMPT_ID,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      ApplicationStopReadyInputSchema.safeParse({
        schema: 'application-stop-ready-input/v1',
        termination: 'clean',
        predecessor: null,
        successor: null,
        extra: true,
      }).success,
    ).toBe(false);

    // 3. Digest-sealed & parity-pinned schemas remain strict (positive base + unrecognized_keys refusal)
    const validReleaseIdentity = {
      schema: 'release-identity/v1',
      sha: SHA,
      inputDigest: DIGEST,
      digest: canonicalDigestPure({ sha: SHA, inputDigest: DIGEST }),
    };
    expect(ReleaseIdentitySchema.safeParse(validReleaseIdentity).success).toBe(true);
    const extraReleaseIdentity = ReleaseIdentitySchema.safeParse({
      ...validReleaseIdentity,
      extra: true,
    });
    expect(extraReleaseIdentity.success).toBe(false);
    if (!extraReleaseIdentity.success) {
      expect(
        extraReleaseIdentity.error.issues.some(
          (issue) => issue.code === 'unrecognized_keys',
        ),
      ).toBe(true);
    }

    const sealedIntent = sealReleaseIntentDeclaration({
      schemaVersion: 2,
      purpose: { status: 'not-provided' },
      workItems: { status: 'none' },
      provenance: { kind: 'human-authored', declaredAt: NOW },
      workItemTransitions: { status: 'unknown', reason: 'not-declared' },
    });
    expect(ReleaseIntentDeclarationSchema.safeParse(sealedIntent).success).toBe(true);
    const extraIntent = ReleaseIntentDeclarationSchema.safeParse({
      ...sealedIntent,
      extra: true,
    });
    expect(extraIntent.success).toBe(false);
    if (!extraIntent.success) {
      expect(
        extraIntent.error.issues.some((issue) => issue.code === 'unrecognized_keys'),
      ).toBe(true);
    }

    const validActivationSet = createActivationSetIdentity({
      logicalReleaseSha: SHA,
      bindings: {},
    });
    expect(ActivationSetIdentitySchema.safeParse(validActivationSet).success).toBe(true);
    const extraActivationSet = ActivationSetIdentitySchema.safeParse({
      ...validActivationSet,
      extra: true,
    });
    expect(extraActivationSet.success).toBe(false);
    if (!extraActivationSet.success) {
      expect(
        extraActivationSet.error.issues.some(
          (issue) => issue.code === 'unrecognized_keys',
        ),
      ).toBe(true);
    }

    const validProcessInstance = {
      platform: 'linux',
      bootId: 'boot-1',
      namespace: 'ns-1',
      startId: '1',
    };
    expect(ProcessInstanceSchema.safeParse(validProcessInstance).success).toBe(true);
    const extraProcessInstance = ProcessInstanceSchema.safeParse({
      ...validProcessInstance,
      extra: true,
    });
    expect(extraProcessInstance.success).toBe(false);
    if (!extraProcessInstance.success) {
      expect(
        extraProcessInstance.error.issues.some(
          (issue) => issue.code === 'unrecognized_keys',
        ),
      ).toBe(true);
    }

    // 4. IndexStateSchema still surfaces state-newer-than-reader unknownKeys
    const loaded = await parseObservationIndexDocument({
      schema: 'node-release-observation-index/v1',
      sequence: 0,
      records: [],
      checkpoints: {},
      expiredCursors: [],
      expiredReferences: [],
      logCursors: {},
      liveLogCursors: {},
      duplicates: 0,
      futureIndexField: 'v-next',
    });
    expect(loaded.unknownKeys).toEqual(['futureIndexField']);
  });
});

function sampleRuntimeGeneration(
  overrides: {
    bootExtras?: Record<string, unknown>;
    processExtras?: Record<string, unknown>;
    logsExtras?: Record<string, unknown>;
    wireServiceExtras?: Record<string, unknown>;
    singleInstanceExtras?: Record<string, unknown>;
    topExtras?: Record<string, unknown>;
    digest?: string;
    bootOverrides?: Record<string, unknown>;
    schema?: string;
  } = {},
) {
  const releaseRoot = `/srv/example-app/releases/${SHA}`;
  const stateRoot = '/srv/example-app/state';
  const content: Record<string, unknown> = {
    schema: overrides.schema ?? 'runtime-generation/v1',
    sha: SHA,
    declarationDigest: DIGEST,
    releaseRoot,
    stateRoot,
    process: {
      name: 'web',
      cwd: '.',
      executable: 'dist/server.js',
      outputs: ['dist/server.js'],
      runtimeStatePaths: [],
      stateRootEnv: ['APP_STATE_ROOT'],
      statePathsEnv: {},
      portEnv: ['PORT'],
      ...(overrides.wireServiceExtras
        ? {
            wireServices: [
              {
                kit: 'example-kit',
                projectId: 'example-app',
                ...overrides.wireServiceExtras,
              },
            ],
          }
        : {}),
      ...(overrides.singleInstanceExtras
        ? {
            singleInstance: {
              maxPauseMs: 5_000,
              ...overrides.singleInstanceExtras,
            },
          }
        : {}),
      logs: {
        out: 'logs/web.out.log',
        error: 'logs/web.error.log',
        combined: 'logs/web.combined.log',
        ...(overrides.logsExtras ?? {}),
      },
      ...(overrides.processExtras ?? {}),
    },
    databaseNames: [],
    managedIdentity: false,
    boot: {
      executable: `${releaseRoot}/dist/server.js`,
      interpreter: '/usr/local/bin/bun',
      launcherSha256: DIGEST,
      args: [],
      cwd: releaseRoot,
      ...(overrides.bootExtras ?? {}),
      ...(overrides.bootOverrides ?? {}),
    },
    ...(overrides.topExtras ?? {}),
  };
  return {
    ...content,
    digest: overrides.digest ?? canonicalDigestPure(content),
  };
}

function sampleProcessActivationWithGeneration(input: {
  generation: Record<string, unknown>;
  bindingExtras?: Record<string, unknown>;
  observationIdentityExtras?: Record<string, unknown>;
  artifactExtras?: Record<string, unknown>;
  releaseIdentityExtras?: Record<string, unknown>;
  activationSetExtras?: Record<string, unknown>;
  activationSetDigest?: string;
  activationSetBindingsOverride?: Record<string, unknown>;
  schemaVersion?: 1 | 2;
}) {
  const releaseRoot = `/srv/example-app/releases/${SHA}`;
  const binding: Record<string, unknown> = {
    sha: SHA,
    releaseRoot,
    outputs: { 'dist/server.js': DIGEST },
    runtimeGeneration: input.generation,
    ...(input.observationIdentityExtras ||
    input.artifactExtras ||
    input.releaseIdentityExtras
      ? {
          observationIdentity: {
            componentId: 'web',
            targetId: 'primary',
            artifact: {
              schema: 'artifact-identity/v1',
              release: {
                schema: 'release-identity/v1',
                sha: SHA,
                inputDigest: DIGEST,
                digest: canonicalDigestPure({ sha: SHA, inputDigest: DIGEST }),
                ...(input.releaseIdentityExtras ?? {}),
              },
              platform: 'linux',
              arch: 'x64',
              runtimeVersion: '1.3.0',
              digest: DIGEST,
              ...(input.artifactExtras ?? {}),
            },
            ...(input.observationIdentityExtras ?? {}),
          },
        }
      : {}),
    ...(input.bindingExtras ?? {}),
  };
  const bindings = { web: binding };
  const activationSetContent: Record<string, unknown> = {
    schema: 'activation-set/v1',
    logicalReleaseSha: SHA,
    bindings: input.activationSetBindingsOverride ?? bindings,
    ...(input.activationSetExtras ?? {}),
  };
  const schemaVersion = input.schemaVersion ?? 2;
  const snapshot = {
    pid: 4321,
    restartCount: 0,
    startedAt: 1_700_000_000_000,
    startTime: {
      status: 'known',
      value: 1_700_000_000_000,
      domain: 'unix-epoch',
      unit: 'milliseconds',
    },
    status: 'online',
    cwd: releaseRoot,
    executable: '/usr/local/bin/bun',
    releaseSha: SHA,
    releaseRoot,
    runtimeGeneration: input.generation,
    definitionCanonical: true,
  };
  return {
    schemaVersion,
    planDigest: DIGEST,
    targetBindingStrategy: 'disruptive',
    selectedProcesses: ['web'],
    actions: { web: 'reconcile' },
    decisions: { web: { action: 'reconcile', reason: 'target-binding-change' } },
    bindings,
    activationSet:
      schemaVersion === 2
        ? {
            ...activationSetContent,
            digest:
              input.activationSetDigest ?? canonicalDigestPure(activationSetContent),
          }
        : null,
    before: { web: snapshot },
    after: { web: snapshot },
    predecessorBindings: bindings,
    operations: [],
    activatedAt: NOW,
  };
}

function sampleVerifiedEventWithActivation(processActivation: Record<string, unknown>) {
  return {
    eventId: `release-verified-${DIGEST}`,
    eventType: 'release.verified/v4',
    occurredAt: NOW,
    observation: DEPLOY_IDENTITY,
    invocationId: INVOCATION_ID,
    attemptId: ATTEMPT_ID,
    sha: SHA,
    payload: {
      schemaVersion: 4,
      receipt: { schemaVersion: 1, sha256: DIGEST, attemptId: ATTEMPT_ID },
      previousSha: null,
      candidate: { digest: DIGEST, reused: false },
      verifiedAt: NOW,
      durationMs: 500,
      plannedStages: null,
      stages: [],
      availability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      processActivation,
      servingDigest: null,
      publication: null,
      releaseIntent: { status: 'not-provided' },
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    },
  };
}

function sampleLifecycleEventWithActivation(processActivation: Record<string, unknown>) {
  return {
    eventId: `release-lifecycle-${DIGEST}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: NOW,
    observation: DEPLOY_IDENTITY,
    invocationId: INVOCATION_ID,
    attemptId: ATTEMPT_ID,
    sha: SHA,
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'production',
      state: 'verified',
      operatorStage: null,
      productionStage: 'verify',
      transitionOrdinal: 3,
      evidence: { kind: 'attempt', path: null },
      releaseIntent: { status: 'not-provided' },
      processActivation,
    },
  };
}

function wrapObservationPage(
  event: Record<string, unknown>,
  options: {
    notice?: { kind: 'state-newer-than-reader'; unknownKeys: string[] };
    sourceEvidence?: Record<string, unknown>;
  } = {},
) {
  const nodeCursor = `nro1_${'a'.repeat(43)}`;
  const ownerCursor = 'v1-00000000000000000001';
  return {
    schema: 'node-release-observation-page/v1',
    status: 'ok',
    ...(options.notice ? { notice: options.notice } : {}),
    records: [
      {
        schema: 'node-release-observation-event/v1',
        sequence: 1,
        cursor: nodeCursor,
        identity: DEPLOY_IDENTITY,
        ownerCursor,
        eventId: event.eventId,
        invocationId: INVOCATION_ID,
        attemptId: ATTEMPT_ID,
        sha: SHA,
        event,
        receiptReference: null,
        logReference: null,
        ...(options.sourceEvidence ? { sourceEvidence: options.sourceEvidence } : {}),
      },
    ],
    byteLength: 512,
    nextCursor: nodeCursor,
  };
}

describe('forward-compatible runtimeGeneration projection in release observation', () => {
  test('NodeReleaseObservationPageSchema and resident read contracts accept unknown additive runtimeGeneration.boot fields with valid digest and emit state-newer-than-reader', () => {
    const futureGen = sampleRuntimeGeneration({
      bootExtras: { futureLauncherFlag: 'v-next' },
    });
    const activation = sampleProcessActivationWithGeneration({ generation: futureGen });
    const verifiedEvent = sampleVerifiedEventWithActivation(activation);
    const rawPage = wrapObservationPage(verifiedEvent);

    const parsedPage = NodeReleaseObservationPageSchema.parse(rawPage);
    expect(parsedPage.status).toBe('ok');
    if (parsedPage.status !== 'ok') throw new Error('expected ok observation page');
    expect(parsedPage.records).toHaveLength(1);
    expect(parsedPage.notice?.kind).toBe('state-newer-than-reader');
    expect(parsedPage.notice?.unknownKeys).toEqual([
      'event.payload.processActivation.activationSet.bindings.*.runtimeGeneration.boot.futureLauncherFlag',
      'event.payload.processActivation.after.*.runtimeGeneration.boot.futureLauncherFlag',
      'event.payload.processActivation.before.*.runtimeGeneration.boot.futureLauncherFlag',
      'event.payload.processActivation.bindings.*.runtimeGeneration.boot.futureLauncherFlag',
      'event.payload.processActivation.predecessorBindings.*.runtimeGeneration.boot.futureLauncherFlag',
    ]);

    const firstRecord = parsedPage.records[0];
    if (
      firstRecord?.event.eventType !== 'release.verified/v4' ||
      !firstRecord.event.payload.processActivation
    ) {
      throw new Error('expected verified record with processActivation');
    }
    const parsedBoot =
      firstRecord.event.payload.processActivation.bindings.web?.runtimeGeneration?.boot;
    expect(parsedBoot?.launcherSha256).toBe(DIGEST);
    expect(parsedBoot && Reflect.get(parsedBoot, 'futureLauncherFlag')).toBe('v-next');
    expect(
      processSnapshotEpochStartMs(firstRecord.event.payload.processActivation.before.web),
    ).toBe(1_700_000_000_000);

    // Idempotent across re-parses and resident/wire read envelopes
    const reparsed = NodeReleaseObservationPageSchema.parse(parsedPage);
    expect(reparsed).toEqual(parsedPage);

    const residentResponse = ResidentNodeReadResponseSchema.parse({
      schema: 'resident-node-read-response/v1',
      requestId: INVOCATION_ID,
      status: 'ok',
      operation: 'node-release-observation-read',
      result: rawPage,
    });
    expect(residentResponse.status).toBe('ok');
    if (
      residentResponse.status !== 'ok' ||
      residentResponse.operation !== 'node-release-observation-read' ||
      residentResponse.result.status !== 'ok'
    ) {
      throw new Error('expected resident observation response');
    }
    expect(residentResponse.result.notice).toEqual(parsedPage.notice);

    const wireResponse = ResidentNodeReadWireResponseSchema.parse(residentResponse);
    expect(wireResponse).toEqual(residentResponse);

    // Merges cleanly with an existing state-newer-than-reader notice
    const mergedPage = NodeReleaseObservationPageSchema.parse(
      wrapObservationPage(verifiedEvent, {
        notice: { kind: 'state-newer-than-reader', unknownKeys: ['writerVersion'] },
      }),
    );
    expect(mergedPage.notice?.unknownKeys).toContain('writerVersion');
    expect(mergedPage.notice?.unknownKeys).toContain(
      'event.payload.processActivation.bindings.*.runtimeGeneration.boot.futureLauncherFlag',
    );
  });

  test('accepts unknown additive fields across nested runtimeGeneration, process, binding, observationIdentity and activationSet with valid digests, and verifies source evidence', () => {
    const richGen = sampleRuntimeGeneration({
      topExtras: { futureGenMeta: { revision: 2 } },
      bootExtras: { futureBootHint: true },
      processExtras: { futureProcessHint: 'isolated' },
      logsExtras: { futureLogFormat: 'jsonl' },
      wireServiceExtras: { futureWireOption: 1 },
      singleInstanceExtras: { futurePauseMode: 'drain' },
    });
    const richActivation = sampleProcessActivationWithGeneration({
      generation: richGen,
      bindingExtras: { futureBindingTag: 'v2' },
      observationIdentityExtras: { futureIdentityHint: 'ok' },
      artifactExtras: { futureArtifactDigest: DIGEST },
      releaseIdentityExtras: { futureReleaseMeta: 'v2' },
      activationSetExtras: { futureSetPolicy: 'strict' },
    });
    const lifecycleEvent = sampleLifecycleEventWithActivation(richActivation);
    const ownerRecord = {
      schemaVersion: 1,
      cursor: 'v1-00000000000000000001',
      ...lifecycleEvent,
    };
    const projected = projectObservationSourceRecord(ownerRecord);
    expect(projected.success).toBe(true);
    if (!projected.success) throw new Error('expected lifecycle source projection');

    const source = observationSourceEvidence(
      z.record(z.string(), z.json()).parse(ownerRecord),
    );
    const page = NodeReleaseObservationPageSchema.parse(
      wrapObservationPage(projected.data, {
        sourceEvidence: {
          status: 'available',
          source,
          acceptedProjectionDigest: canonicalDigestPure(projected.data),
          provenance: 'captured',
        },
      }),
    );
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('expected ok page');
    const keys = page.notice?.unknownKeys ?? [];
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.runtimeGeneration.futureGenMeta',
    );
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.runtimeGeneration.boot.futureBootHint',
    );
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.runtimeGeneration.process.futureProcessHint',
    );
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.runtimeGeneration.process.logs.futureLogFormat',
    );
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.runtimeGeneration.process.wireServices.*.futureWireOption',
    );
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.runtimeGeneration.process.singleInstance.futurePauseMode',
    );
    expect(keys).toContain('event.payload.processActivation.bindings.*.futureBindingTag');
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.observationIdentity.futureIdentityHint',
    );
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.observationIdentity.artifact.futureArtifactDigest',
    );
    expect(keys).toContain(
      'event.payload.processActivation.bindings.*.observationIdentity.artifact.release.futureReleaseMeta',
    );
    expect(keys).toContain(
      'event.payload.processActivation.activationSet.futureSetPolicy',
    );
    const verifiedEvidence = verifyNodeSourceEvidence(page.records[0]);
    expect(verifiedEvidence.status).toBe('proved');

    // Known fields only -> no notice emitted
    const knownOnlyPage = NodeReleaseObservationPageSchema.parse(
      wrapObservationPage(
        sampleVerifiedEventWithActivation(
          sampleProcessActivationWithGeneration({
            generation: sampleRuntimeGeneration(),
          }),
        ),
      ),
    );
    expect(knownOnlyPage.notice).toBeUndefined();
  });

  test('exporter reconciles and reads future runtimeGeneration records with notice while keeping IndexState unknownKeys clean for lossless writes', async () => {
    const root = await tempRoot('obs-future-runtime-gen-');
    const runtimeRoot = path.join(root, 'app-runtime');
    const stateRoot = path.join(root, 'node-state');
    const catalogFile = path.join(root, 'catalog.json');
    await mkdir(runtimeRoot, { recursive: true });
    await writeFile(
      catalogFile,
      JSON.stringify({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity: DEPLOY_IDENTITY,
            runtimeRoot,
            registeredAt: NOW,
            targets: [],
          },
        ],
      }),
    );

    const futureGen = sampleRuntimeGeneration({
      bootExtras: { futureLauncherFlag: 'v-next' },
    });
    const verifiedEvent = sampleVerifiedEventWithActivation(
      sampleProcessActivationWithGeneration({ generation: futureGen }),
    );
    await appendObservationEvent(runtimeRoot, verifiedEvent);

    const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
    const reconciled = await exporter.reconcile();
    expect(reconciled.appendedRecords).toBe(1);

    const page = await exporter.read({ limit: 50 });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('expected ok page from exporter');
    expect(page.records).toHaveLength(1);
    expect(page.notice?.kind).toBe('state-newer-than-reader');
    expect(page.notice?.unknownKeys).toContain(
      'event.payload.processActivation.bindings.*.runtimeGeneration.boot.futureLauncherFlag',
    );

    // IndexState itself lost no envelope keys, so administrative index operations stay unblocked
    const loadedIndex = await exporter.readIndexState();
    expect(loadedIndex.unknownKeys).toEqual([]);
  });

  test('negative controls: corrupted digests, write-time unknown keys, wrong types and non-JSON unknown values are rejected', () => {
    const badDigest = '0'.repeat(64);

    // 1. Corrupted runtimeGeneration digest with known fields only -> refused everywhere
    const corruptedKnownGen = sampleRuntimeGeneration({ digest: badDigest });
    const corruptedKnownEvent = sampleVerifiedEventWithActivation(
      sampleProcessActivationWithGeneration({ generation: corruptedKnownGen }),
    );
    expect(
      NodeReleaseObservationPageSchema.safeParse(wrapObservationPage(corruptedKnownEvent))
        .success,
    ).toBe(false);
    expect(
      ResidentNodeReadResponseSchema.safeParse({
        schema: 'resident-node-read-response/v1',
        requestId: INVOCATION_ID,
        status: 'ok',
        operation: 'node-release-observation-read',
        result: wrapObservationPage(corruptedKnownEvent),
      }).success,
    ).toBe(false);
    expect(
      projectObservationSourceRecord({
        schemaVersion: 1,
        cursor: 'v1-00000000000000000001',
        ...corruptedKnownEvent,
      }).success,
    ).toBe(false);
    expect(ReleaseVerifiedEventV4Schema.safeParse(corruptedKnownEvent).success).toBe(
      false,
    );
    expect(
      ReleaseLifecycleEventSchema.safeParse(
        sampleLifecycleEventWithActivation(
          sampleProcessActivationWithGeneration({ generation: corruptedKnownGen }),
        ),
      ).success,
    ).toBe(false);

    // 2. Corrupted runtimeGeneration digest WITH an unknown additive field -> still refused
    const corruptedFutureGen = sampleRuntimeGeneration({
      bootExtras: { futureLauncherFlag: 'tampered' },
      digest: badDigest,
    });
    expect(
      NodeReleaseObservationPageSchema.safeParse(
        wrapObservationPage(
          sampleVerifiedEventWithActivation(
            sampleProcessActivationWithGeneration({ generation: corruptedFutureGen }),
          ),
        ),
      ).success,
    ).toBe(false);

    // 3. Corrupted activationSet digest and mismatched activationSet.bindings -> refused
    const validFutureGen = sampleRuntimeGeneration({
      bootExtras: { futureLauncherFlag: 'v-next' },
    });
    expect(
      NodeReleaseObservationPageSchema.safeParse(
        wrapObservationPage(
          sampleVerifiedEventWithActivation(
            sampleProcessActivationWithGeneration({
              generation: validFutureGen,
              activationSetDigest: badDigest,
            }),
          ),
        ),
      ).success,
    ).toBe(false);
    const otherFutureGen = sampleRuntimeGeneration({
      bootExtras: { futureLauncherFlag: 'diverged' },
    });
    expect(
      NodeReleaseObservationPageSchema.safeParse(
        wrapObservationPage(
          sampleVerifiedEventWithActivation(
            sampleProcessActivationWithGeneration({
              generation: validFutureGen,
              activationSetBindingsOverride: {
                web: {
                  sha: SHA,
                  releaseRoot: `/srv/example-app/releases/${SHA}`,
                  outputs: { 'dist/server.js': DIGEST },
                  runtimeGeneration: otherFutureGen,
                },
              },
            }),
          ),
        ),
      ).success,
    ).toBe(false);

    // 4. Write-time RuntimeGenerationSchema & Strict* schemas still reject unknown keys
    for (const badWriteGen of [
      sampleRuntimeGeneration({ bootExtras: { futureLauncherFlag: 'v-next' } }),
      sampleRuntimeGeneration({ processExtras: { futureProcessField: true } }),
      sampleRuntimeGeneration({ topExtras: { futureTopField: 1 } }),
    ]) {
      const parsed = RuntimeGenerationSchema.safeParse(badWriteGen);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(
          parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys'),
        ).toBe(true);
      }
    }
    const futureActivation = sampleProcessActivationWithGeneration({
      generation: validFutureGen,
    });
    expect(ProcessActivationEvidenceSchema.safeParse(futureActivation).success).toBe(
      false,
    );
    expect(
      StrictReleaseVerifiedEventV4Schema.safeParse(
        sampleVerifiedEventWithActivation(futureActivation),
      ).success,
    ).toBe(false);
    expect(
      StrictReleaseLifecycleEventSchema.safeParse(
        sampleLifecycleEventWithActivation(futureActivation),
      ).success,
    ).toBe(false);
    expect(
      ActivationSetIdentitySchema.safeParse(futureActivation.activationSet).success,
    ).toBe(false);

    // 5. Wrong known-field type, invariant violation, unsupported schema version, and non-JSON unknown values
    expect(
      NodeReleaseObservationPageSchema.safeParse(
        wrapObservationPage(
          sampleVerifiedEventWithActivation(
            sampleProcessActivationWithGeneration({
              generation: sampleRuntimeGeneration({
                bootOverrides: { launcherSha256: 'not-a-sha' },
              }),
            }),
          ),
        ),
      ).success,
    ).toBe(false);
    expect(
      NodeReleaseObservationPageSchema.safeParse(
        wrapObservationPage(
          sampleVerifiedEventWithActivation(
            sampleProcessActivationWithGeneration({
              generation: sampleRuntimeGeneration({ schema: 'runtime-generation/v2' }),
            }),
          ),
        ),
      ).success,
    ).toBe(false);
    expect(
      NodeReleaseObservationPageSchema.safeParse(
        wrapObservationPage(
          sampleVerifiedEventWithActivation(
            sampleProcessActivationWithGeneration({
              generation: sampleRuntimeGeneration(),
              bindingExtras: { nonJsonFn: () => 'hostile' },
              schemaVersion: 1,
            }),
          ),
        ),
      ).success,
    ).toBe(false);
    expect(
      NodeReleaseObservationPageSchema.safeParse(
        wrapObservationPage(
          sampleVerifiedEventWithActivation(
            sampleProcessActivationWithGeneration({
              generation: sampleRuntimeGeneration(),
              bindingExtras: { negativeZero: -0 },
              schemaVersion: 1,
            }),
          ),
        ),
      ).success,
    ).toBe(false);
  });
});
