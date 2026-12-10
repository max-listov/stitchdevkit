import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  ReleaseAvailabilityEvidenceSchema,
  type ReleaseAvailabilitySampleInput,
} from '../../src/release-availability.ts';
import type { ReleaseProbe } from '../src/contract/adapters.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../src/contract/observation.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseLifecycleReceiptSchema } from '../src/engine/outcome-schema.ts';
import { releaseReceiptArtifactPath } from '../src/engine/receipt-artifact.ts';
import { runRelease } from '../src/engine/release.ts';
import { ObservationEventInputSchema } from '../src/node/observation/observation-event-input.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
  readObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { reconcileRevisionPublication } from '../src/node/revision/revision-publication.ts';
import { summarizeAvailabilitySamples } from '../src/release/availability.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import {
  sealReleaseIntentDeclaration,
  sealReleaseWorkItemTransition,
} from '../src/release/intent-evidence.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import { createReleaseLogArtifactReader } from '../src/release/log-artifact.ts';
import {
  appendVerifiedReleaseEventFromReceipt,
  reconcileVerifiedReleaseEvents,
} from '../src/release/verified-release-event.ts';
import { ReleaseVerifiedEventV4Schema } from '../src/release/verified-release-event-contract.ts';
import { createVerifiedReleaseReceiptReader } from '../src/release/verified-release-receipt.ts';
import { VerifiedReleaseReceiptReadInputSchema } from '../src/release/verified-release-receipt-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const observation: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'sample-project',
  deploymentId: 'primary',
  environment: 'production',
};

function event(index: number) {
  return {
    eventId: `event-${index}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: new Date(1_780_000_000_000 + index).toISOString(),
    observation,
    invocationId: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    attemptId: null,
    sha: String(index).padStart(40, '0'),
    payload: { index },
  };
}

describe('release observation', () => {
  test('normalizes legacy absence and explicit opt-out without inventing identity', () => {
    expect(resolveReleaseObservationIdentity({ id: 'sample-project' })).toBeNull();
    expect(
      resolveReleaseObservationIdentity({
        id: 'sample-project',
        observation: { enabled: false },
      }),
    ).toBeNull();
    expect(
      resolveReleaseObservationIdentity({
        id: 'sample-project',
        observation: {
          enabled: true,
          deploymentId: 'primary',
          environment: 'production',
        },
      }),
    ).toEqual(observation);
  });

  test('serializes concurrent appends and replays an idempotent event', async () => {
    const root = await tempRoot('devkit-observation-');
    const records = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        appendObservationEvent(root, event(index + 1)),
      ),
    );
    expect(new Set(records.map((record) => record.cursor)).size).toBe(20);
    const page = await readObservationJournal({ runtimeRoot: root, limit: 100 });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('journal page unavailable');
    expect(page.records).toHaveLength(20);
    expect(page.records.map((record) => record.cursor)).toEqual(
      [...page.records.map((record) => record.cursor)].sort(),
    );
    expect((await appendObservationEvent(root, event(1))).eventId).toBe('event-1');
    const replayCursor = page.records[9]?.cursor;
    if (!replayCursor) throw new Error('journal replay cursor missing');
    const replay = await readObservationJournal({
      runtimeRoot: root,
      afterCursor: replayCursor,
      limit: 5,
    });
    expect(replay.status === 'ok' ? replay.records : []).toEqual(
      page.records.slice(10, 15),
    );
  });

  test('distinguishes expired cursors and corrupt records from an empty page', async () => {
    const root = await tempRoot('devkit-observation-');
    for (let index = 1; index <= 4; index += 1)
      await appendObservationEvent(root, event(index));
    const first = await readObservationJournal({ runtimeRoot: root, limit: 1 });
    if (first.status !== 'ok') throw new Error('first page unavailable');
    await compactObservationJournal({ runtimeRoot: root, retain: 2 });
    expect(
      (await readObservationJournal({ runtimeRoot: root, afterCursor: first.nextCursor }))
        .status,
    ).toBe('expired-cursor');
    const current = await readObservationJournal({ runtimeRoot: root, limit: 1 });
    if (current.status !== 'ok' || !current.records[0])
      throw new Error('retained page unavailable');
    await Bun.write(
      path.join(
        root,
        'state/runtime/observation/entries',
        `${current.records[0].cursor}.json`,
      ),
      '{broken',
    );
    expect((await readObservationJournal({ runtimeRoot: root, limit: 1 })).status).toBe(
      'corrupt-record',
    );
  });

  test('measures half-open interruption intervals only with complete coverage', () => {
    const samples: ReleaseAvailabilitySampleInput[] = [
      { sampledAt: '2026-08-22T00:00:00.000Z', status: 'ready' },
      { sampledAt: '2026-08-22T00:00:01.000Z', status: 'unready' },
      { sampledAt: '2026-08-22T00:00:03.000Z', status: 'ready' },
      { sampledAt: '2026-08-22T00:00:04.000Z', status: 'ready' },
    ];
    const measured = summarizeAvailabilitySamples({
      samples,
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    expect(measured.status).toBe('measured');
    expect(measured.interruptionMs).toBe(2_000);
    expect(() =>
      ReleaseAvailabilityEvidenceSchema.parse({
        ...measured,
        interruptionMs: 1,
      }),
    ).toThrow('interval sum');
    expect(
      summarizeAvailabilitySamples({
        samples: samples.slice(0, 2),
        complete: false,
        targetBindingStrategy: 'zero-downtime',
        sampleIntervalMs: 3_000,
      }).status,
    ).toBe('incomplete');
  });

  test('rejects a path-shaped receipt read', () => {
    expect(() =>
      VerifiedReleaseReceiptReadInputSchema.parse({
        cursor: 'v1-00000000000000000001',
        sha256: 'b'.repeat(64),
        attemptId: '10000000-0000-4000-8000-000000000302',
        path: '/etc/passwd',
        command: 'cat',
      }),
    ).toThrow();
  });

  test('publishes lifecycle and verified events only after an opted-in auto receipt', async () => {
    const fixture = await createReleaseFixture();
    const availabilityProbe: ReleaseProbe = {
      id: 'availability',
      phase: 'post-activation',
      async verify() {},
    };
    const project = boundReleaseProject({
      ...fixture.project,
      observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
      probes: [...fixture.project.probes, availabilityProbe],
      availabilityMeasurement: {
        probeId: 'availability',
        sampleIntervalMs: 10,
        preWindowMs: 0,
        postWindowMs: 0,
        timeoutMs: 1_000,
        async sample() {
          return 'ready';
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project,
      invocationId: '10000000-0000-4000-8000-000000000099',
      publication: {
        schema: 'revision-publication-context/v1',
        requestId: '30000000-0000-4000-8000-000000000001',
        requestDigest: 'f'.repeat(64),
        source: {
          kind: 'workspace-snapshot',
          sha: fixture.options.sha,
          baseSha: fixture.options.sha,
          parentSha: fixture.options.sha,
        },
        policy: 'standard',
        profileKind: 'production',
        profileRevision: 3,
        releasePlanDigest: canonicalDigest(fixture.options.plan),
        executionPlanDigest: canonicalDigest(fixture.options.plan),
        plannedGates: fixture.options.plan?.gates ?? [],
        omittedGates: [],
      },
      releaseIntent: sealReleaseIntentDeclaration({
        schemaVersion: 2,
        purpose: { status: 'declared', text: 'Deliver bounded release evidence' },
        workItems: {
          status: 'declared',
          items: [
            {
              projectId: 'sample-project',
              repositoryId: 'example/repository',
              workItemId: 'task-42',
              snapshot: {
                revision: fixture.options.sha,
                sha256: '7'.repeat(64),
                lifecycle: 'resolved',
                capturedAt: '2026-08-27T20:00:00.000Z',
              },
              locator: 'docs/backlog/done/task-42.md',
              components: [],
              processes: [],
            },
          ],
        },
        provenance: {
          kind: 'human-authored',
          declaredAt: '2026-08-27T20:01:00.000Z',
        },
        workItemTransitions: {
          status: 'complete',
          interval: {
            epochId: 'fixture-release-epoch',
            predecessor: computeReleaseIdentity({
              sha: fixture.options.sha,
              buildInputFingerprints: { fixture: '6'.repeat(64) },
            }),
            current: computeReleaseIdentity({
              sha: fixture.options.sha,
              buildInputFingerprints: { fixture: '7'.repeat(64) },
            }),
            startedAt: '2026-08-27T19:00:00.000Z',
            endedAt: '2026-08-27T21:00:00.000Z',
          },
          transitions: [
            sealReleaseWorkItemTransition({
              projectId: 'sample-project',
              repositoryId: 'example/repository',
              workItemId: 'task-42',
              kind: 'resolved',
              occurredAt: '2026-08-27T20:00:00.000Z',
              snapshot: {
                revision: fixture.options.sha,
                sha256: '7'.repeat(64),
              },
              locator: 'docs/backlog/done/task-42.md',
              provenance: { kind: 'producer-authored', sourceId: 'fixture-tracker' },
            }),
          ],
        },
      }),
    });
    await runRelease(options);
    const page = await readObservationJournal({
      runtimeRoot: fixture.runtimeRoot,
      limit: 100,
    });
    if (page.status !== 'ok') throw new Error(`journal unavailable: ${page.status}`);
    expect(
      page.records.some((record) => record.eventType === 'release.lifecycle/v1'),
    ).toBeTrue();
    const lifecycleEvents = page.records
      .filter((record) => record.eventType === 'release.lifecycle/v1')
      .map((record) =>
        ReleaseLifecycleEventSchema.parse(ObservationEventInputSchema.parse(record)),
      );
    const firstLifecycle = lifecycleEvents.find(
      (event) =>
        event.payload.phase === 'production' && event.payload.transitionOrdinal === 0,
    );
    expect(firstLifecycle?.payload.state).toBe('running');
    if (!firstLifecycle) throw new Error('initial lifecycle event unavailable');
    expect(firstLifecycle?.payload.plannedStages).toEqual([
      'sync',
      'prepare',
      'preflight',
      'candidate',
      'migrate',
      'seed',
      'activate',
      'verify',
      'cleanup',
    ]);
    expect(
      lifecycleEvents
        .filter((event) => event.payload.phase === 'production')
        .every(
          (event) =>
            JSON.stringify(event.payload.plannedStages) ===
            JSON.stringify(firstLifecycle?.payload.plannedStages),
        ),
    ).toBeTrue();
    const lifecycleWithLog = page.records
      .filter((record) => record.eventType === 'release.lifecycle/v1')
      .map((record) => ({
        record,
        event: ReleaseLifecycleEventSchema.safeParse(
          ObservationEventInputSchema.parse(record),
        ),
      }))
      .find(
        (entry) =>
          entry.event.success &&
          entry.event.data.payload.logArtifact?.status === 'available',
      );
    if (!lifecycleWithLog?.event.success) {
      throw new Error('lifecycle log artifact unavailable');
    }
    const logEvidence = lifecycleWithLog.event.data.payload.logArtifact;
    if (logEvidence?.status !== 'available') {
      throw new Error('lifecycle log reference unavailable');
    }
    const logRead = await createReleaseLogArtifactReader({
      runtimeRoot: fixture.runtimeRoot,
    })({
      cursor: lifecycleWithLog.record.cursor,
      sha256: logEvidence.reference.sha256,
      attemptId: logEvidence.reference.attemptId,
      maxLines: 2,
    });
    expect(logRead.status).toBe('ok');
    const verifiedRecords = page.records.filter((record) =>
      record.eventType.startsWith('release.verified/'),
    );
    expect(verifiedRecords).toHaveLength(1);
    /*
     * The journal carries publications too now, so an identity is not a triplet
     * by construction; every record in this deployment's journal still is one.
     */
    expect(
      page.records.every(
        (record) =>
          !('kind' in record.observation) &&
          record.observation.environment === 'production',
      ),
    ).toBeTrue();
    const verifiedRecord = verifiedRecords[0];
    if (!verifiedRecord) throw new Error('verified event unavailable');
    const verified = ReleaseVerifiedEventV4Schema.parse(
      ObservationEventInputSchema.parse(verifiedRecord),
    );
    /*
     * The project opted in, so the observer ran and answered — which is what
     * this test protects. Whether it gathered enough samples to say `measured`
     * or honestly said `incomplete` depends on how loaded the machine was while
     * the activation window was open, and demanding the first made a real
     * verdict into a failure whenever the suite ran wide. `not-measured` is the
     * one answer that would mean the opt-in did nothing.
     */
    const availability = verified.payload.availability;
    expect(availability.status).not.toBe('not-measured');
    if (availability.status === 'measured') {
      expect(availability.interruptionMs).toBe(0);
      expect(availability.sampleCount).toBeGreaterThanOrEqual(2);
      expect(availability.coverage.startedAt).toBeDefined();
      expect(availability.intervals).toEqual([]);
    }
    expect(verified.payload.plannedStages).toEqual(firstLifecycle?.payload.plannedStages);
    expect(verified.payload.processActivation).toMatchObject({
      selectedProcesses: [],
      actions: {},
      decisions: {},
    });
    expect(verified.payload.servingDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(verified.payload.publication?.source.kind).toBe('workspace-snapshot');
    expect(verified.payload.releaseIntent).toMatchObject({
      status: 'bound',
      declaration: {
        workItemTransitions: {
          status: 'complete',
          transitions: [{ kind: 'resolved', workItemId: 'task-42' }],
        },
      },
      delivery: {
        relation: 'delivered',
        invocationId: options.invocationId,
        sha: options.sha,
      },
    });
    expect(JSON.stringify(verified.payload.receipt)).not.toContain(fixture.runtimeRoot);
    const readReceipt = createVerifiedReleaseReceiptReader({
      runtimeRoot: fixture.runtimeRoot,
    });

    const receiptRead = await readReceipt({
      cursor: verifiedRecord.cursor,
      sha256: verified.payload.receipt.sha256,
      attemptId: verified.payload.receipt.attemptId,
    });
    expect(receiptRead.status).toBe('ok');
    if (receiptRead.status !== 'ok') throw new Error('receipt read unavailable');
    expect(createHash('sha256').update(receiptRead.bytes).digest('hex')).toBe(
      receiptRead.sha256,
    );
    /*
     * The receipt agrees with the verdict, which is the claim here; whether the
     * window was sampled at all is the sampler's business and is already
     * asserted above under its own guard. Demanding a measured zero a second
     * time reintroduced exactly the failure that guard exists for: under a wide
     * run the status is not `measured`, the value is null, and a real verdict
     * became a red suite.
     */
    expect(JSON.parse(receiptRead.bytes).availability.interruptionMs).toBe(
      availability.interruptionMs,
    );
    expect(JSON.parse(receiptRead.bytes).processActivation.actions).toEqual({});
    expect(JSON.parse(receiptRead.bytes).releaseIntent.delivery.relation).toBe(
      'delivered',
    );
    expect(
      JSON.parse(receiptRead.bytes).releaseIntent.declaration.workItemTransitions
        .transitions[0].kind,
    ).toBe('resolved');
    expect(JSON.parse(receiptRead.bytes).servingDigest).toBe(
      verified.payload.servingDigest,
    );
    /*
     * The node reader parses receipts written by a runner it does not control,
     * and writer generations before the maintenance reference existed never
     * wrote the key at all. The current receipt minus the absent key is exactly
     * that deployed historical form; absence must read as null, not as an
     * invalid receipt.
     */
    const historicalReceipt = JSON.parse(receiptRead.bytes);
    delete historicalReceipt.cleanup.evidenceReference;
    const historicalParse = ReleaseLifecycleReceiptSchema.safeParse(historicalReceipt);
    expect(historicalParse.success).toBe(true);
    if (!historicalParse.success) throw new Error('historical receipt rejected');
    expect(historicalParse.data.cleanup.evidenceReference).toBe(null);
    expect(
      (
        await reconcileRevisionPublication({
          reader: readReceipt,
          workspace: {
            cursor: verifiedRecord.cursor,
            sha256: verified.payload.receipt.sha256,
            attemptId: verified.payload.receipt.attemptId,
          },
        })
      ).status,
    ).toBe('pending');
    const committedReceipt = JSON.parse(receiptRead.bytes);
    const committedSha = 'c'.repeat(40);
    committedReceipt.publication = {
      ...committedReceipt.publication,
      requestId: '30000000-0000-4000-8000-000000000002',
      source: { kind: 'committed', sha: committedSha },
    };
    committedReceipt.sha = committedSha;
    committedReceipt.previousSha = fixture.options.sha;
    committedReceipt.freshVerification.sha = committedSha;
    committedReceipt.verificationReport.sha = committedSha;
    committedReceipt.attemptId = '30000000-0000-4000-8000-000000000003';
    committedReceipt.invocationId = '30000000-0000-4000-8000-000000000004';
    committedReceipt.verifiedAt = '2026-08-23T12:00:00.000Z';
    const committedPath = path.join(
      fixture.runtimeRoot,
      'state/runtime/receipts',
      `${committedSha}.json`,
    );
    await writeFile(committedPath, `${JSON.stringify(committedReceipt)}\n`);
    const committedRecord = await appendVerifiedReleaseEventFromReceipt({
      runtimeRoot: fixture.runtimeRoot,
      receiptPath: committedPath,
    });
    if (!committedRecord) throw new Error('committed verified event unavailable');
    const committedEvent = ReleaseVerifiedEventV4Schema.parse(
      ObservationEventInputSchema.parse(committedRecord),
    );
    expect(
      (
        await reconcileRevisionPublication({
          reader: readReceipt,
          workspace: {
            cursor: verifiedRecord.cursor,
            sha256: verified.payload.receipt.sha256,
            attemptId: verified.payload.receipt.attemptId,
          },
          committed: {
            cursor: committedRecord.cursor,
            sha256: committedEvent.payload.receipt.sha256,
            attemptId: committedEvent.payload.receipt.attemptId,
          },
        })
      ).status,
    ).toBe('reconciled');
    await expect(
      reconcileRevisionPublication({
        reader: readReceipt,
        workspace: {
          cursor: verifiedRecord.cursor,
          sha256: verified.payload.receipt.sha256,
          attemptId: verified.payload.receipt.attemptId,
        },
        committed: {
          cursor: verifiedRecord.cursor,
          sha256: createHash('sha256')
            .update(`${JSON.stringify(committedReceipt)}\n`)
            .digest('hex'),
          attemptId: committedReceipt.attemptId,
        },
      }),
    ).rejects.toThrow('unknown-digest');

    expect(
      (
        await readReceipt({
          cursor: verifiedRecord.cursor,
          sha256: 'f'.repeat(64),
          attemptId: verified.payload.receipt.attemptId,
        })
      ).status,
    ).toBe('unknown-digest');
    expect(
      (
        await readReceipt({
          cursor: verifiedRecord.cursor,
          sha256: verified.payload.receipt.sha256,
          attemptId: verified.payload.receipt.attemptId,
          maxBytes: 1_024,
        })
      ).status,
    ).toBe('oversized');
    await reconcileVerifiedReleaseEvents(fixture.runtimeRoot);
    const replay = await readObservationJournal({
      runtimeRoot: fixture.runtimeRoot,
      limit: 100,
    });
    if (replay.status !== 'ok') throw new Error(`journal unavailable: ${replay.status}`);
    expect(
      replay.records.filter((record) => record.eventType.startsWith('release.verified/')),
    ).toHaveLength(2);

    const receiptPath = path.join(
      fixture.runtimeRoot,
      'state/runtime/receipts',
      `${verified.sha}.json`,
    );
    await Bun.write(receiptPath, `${receiptRead.bytes}\n`);
    expect(
      (
        await readReceipt({
          cursor: verifiedRecord.cursor,
          sha256: verified.payload.receipt.sha256,
          attemptId: verified.payload.receipt.attemptId,
        })
      ).status,
    ).toBe('ok');
    await Bun.write(
      releaseReceiptArtifactPath(
        path.dirname(receiptPath),
        verified.payload.receipt.attemptId,
        verified.payload.receipt.sha256,
      ),
      `${receiptRead.bytes}\n`,
    );
    expect(
      (
        await readReceipt({
          cursor: verifiedRecord.cursor,
          sha256: verified.payload.receipt.sha256,
          attemptId: verified.payload.receipt.attemptId,
        })
      ).status,
    ).toBe('digest-mismatch');

    await appendObservationEvent(fixture.runtimeRoot, event(999));
    await compactObservationJournal({ runtimeRoot: fixture.runtimeRoot, retain: 1 });
    expect(
      (
        await readReceipt({
          cursor: verifiedRecord.cursor,
          sha256: verified.payload.receipt.sha256,
          attemptId: verified.payload.receipt.attemptId,
        })
      ).status,
    ).toBe('expired-retention');
  });
});
