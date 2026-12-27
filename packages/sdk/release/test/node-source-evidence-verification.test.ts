import { expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import type { ObservationEventInput } from '../src/node/observation/observation-event-input.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { digest } from '../src/node/observation/release-identity.ts';
import { verifyNodeSourceEvidence } from '../src/node/observation/source-evidence-verification.ts';
import { ReleaseVerifiedEventV4Schema } from '../src/release/verified-release-event-contract.ts';

const tempRoot = temporaryRoots();

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'verifier-fixture',
  deploymentId: 'primary',
  environment: 'production',
};

function lifecycle() {
  return {
    eventId: `release-lifecycle-${'a'.repeat(64)}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: '2026-10-10T13:00:00.000Z',
    observation: identity,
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
    },
  };
}

/** A verified event of the newest form, the one whose strict schema rejected the owner's envelope. */
function verifiedV4() {
  return ReleaseVerifiedEventV4Schema.parse({
    eventId: `release-verified-${'b'.repeat(64)}`,
    eventType: 'release.verified/v4',
    occurredAt: '2026-10-10T13:05:00.000Z',
    observation: identity,
    invocationId: '10000000-0000-4000-8000-000000000002',
    attemptId: '20000000-0000-4000-8000-000000000002',
    sha: 'a'.repeat(40),
    payload: {
      schemaVersion: 4,
      receipt: {
        schemaVersion: 1,
        sha256: 'c'.repeat(64),
        attemptId: '20000000-0000-4000-8000-000000000002',
      },
      previousSha: null,
      candidate: { digest: 'd'.repeat(64), reused: false },
      verifiedAt: '2026-10-10T13:05:00.000Z',
      durationMs: 10,
      plannedStages: null,
      stages: [],
      availability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      processActivation: null,
      servingDigest: null,
      publication: null,
      releaseIntent: { status: 'not-provided' },
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    },
  });
}

async function pageOf(events: ObservationEventInput[]) {
  const root = await tempRoot('node-source-verifier-');
  const owner = path.join(root, 'owner');
  const catalogFile = path.join(root, 'catalog.json');
  for (const event of events) await appendObservationEvent(owner, event);
  await writeFile(
    catalogFile,
    canonicalJson(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity,
            runtimeRoot: owner,
            targets: [],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: '2026-10-10T13:00:00.000Z',
          },
        ],
      }),
    ),
  );
  const node = createNodeReleaseObservationExporter({
    stateRoot: path.join(root, 'node'),
    catalogFile,
  });
  await node.reconcile();
  const page = await node.read({ includeSourceEvidence: true });
  if (page.status !== 'ok') throw new Error('page unavailable');
  return Object.assign(page.records, { node, stateRoot: path.join(root, 'node') });
}

test('every event type the node exports is proved by the one function, including the newest verified form', async () => {
  const records = await pageOf([lifecycle(), verifiedV4()]);
  expect(records.map((record) => record.event.eventType).sort()).toEqual([
    'release.lifecycle/v1',
    'release.verified/v4',
  ]);
  for (const record of records) {
    const verdict = verifyNodeSourceEvidence(record);
    expect(verdict.status).toBe('proved');
    if (verdict.status === 'proved') {
      expect(verdict.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(verdict.projectionDigest).toMatch(/^[0-9a-f]{64}$/);
    }
  }
});

test('evidence recovered for a verified v4 after its artifact was lost is reconstructed and proved, not unproven', async () => {
  const records = await pageOf([verifiedV4()]);
  const original = records.find(
    (entry) => entry.event.eventType === 'release.verified/v4',
  );
  expect(original?.sourceEvidence).toMatchObject({
    status: 'available',
    provenance: 'captured',
  });
  /* The artifact the exporter wrote is gone; the owner's journal is still there. */
  await rm(path.join(records.stateRoot, 'source-evidence'), {
    recursive: true,
    force: true,
  });
  await records.node.reconcile();
  const page = await records.node.read({ includeSourceEvidence: true });
  if (page.status !== 'ok') throw new Error('page unavailable');
  const recovered = page.records.find(
    (entry) => entry.event.eventType === 'release.verified/v4',
  );
  expect(recovered?.sourceEvidence).toMatchObject({
    status: 'available',
    provenance: 'reconstructed',
  });
  expect(verifyNodeSourceEvidence(recovered).status).toBe('proved');
});

test('a changed field is refused and named, whichever side was altered', async () => {
  const records = await pageOf([lifecycle(), verifiedV4()]);
  for (const record of records) {
    const copy = structuredClone(record);
    /* The delivered event no longer matches the owner's record. */
    Reflect.set(copy.event, 'sha', 'f'.repeat(40));
    expect(verifyNodeSourceEvidence(copy)).toMatchObject({
      status: 'refused',
      field: 'event.sha',
    });
    /* The owner's record was altered under its digest. */
    const evidence = structuredClone(record);
    if (evidence.sourceEvidence?.status !== 'available') throw new Error('no evidence');
    evidence.sourceEvidence.source.record.sha = 'f'.repeat(40);
    expect(verifyNodeSourceEvidence(evidence)).toMatchObject({
      status: 'refused',
      field: 'sourceEvidence.source.digest',
    });
    /* The digest the page states is not the projection's. */
    const stated = structuredClone(record);
    if (stated.sourceEvidence?.status !== 'available') throw new Error('no evidence');
    stated.sourceEvidence.acceptedProjectionDigest = '0'.repeat(64);
    expect(verifyNodeSourceEvidence(stated)).toMatchObject({
      status: 'refused',
      field: 'sourceEvidence.acceptedProjectionDigest',
    });
  }
});

test('a record read without source evidence, and something that is not a record, are refused', async () => {
  const [record] = await pageOf([lifecycle()]);
  if (!record) throw new Error('no record');
  const { sourceEvidence: _evidence, ...bare } = structuredClone(record);
  expect(verifyNodeSourceEvidence(bare)).toMatchObject({
    status: 'refused',
    field: 'sourceEvidence',
  });
  expect(verifyNodeSourceEvidence({ nothing: true })).toMatchObject({
    status: 'refused',
  });
});

/*
 * A node of an earlier release stated the digest of the event it had, before the schema learned the
 * fields that default (`recovery`, `recoveryReasons`). The record is intact; reading it must not
 * require the reader to put a digest of its own in the node's place.
 */
test('a record whose stated digest was computed before the defaulted fields existed is proved, and tampering is still refused', async () => {
  const [record] = await pageOf([lifecycle()]);
  if (!record) throw new Error('no record');
  const earlier = structuredClone(record);
  if (earlier.sourceEvidence?.status !== 'available') throw new Error('no evidence');
  /* What the earlier node stated: the digest of the event as it wrote it, without the defaults. */
  earlier.sourceEvidence.acceptedProjectionDigest = digest(lifecycle());
  expect(earlier.sourceEvidence.acceptedProjectionDigest).not.toBe(
    record.sourceEvidence?.status === 'available'
      ? record.sourceEvidence.acceptedProjectionDigest
      : '',
  );
  expect(verifyNodeSourceEvidence(earlier)).toMatchObject({
    status: 'proved',
    projectionDigest: earlier.sourceEvidence.acceptedProjectionDigest,
  });
  /* The delivered event was altered: the same digest no longer proves it, and the field is named. */
  const altered = structuredClone(earlier);
  Reflect.set(altered.event, 'sha', 'f'.repeat(40));
  expect(verifyNodeSourceEvidence(altered)).toMatchObject({
    status: 'refused',
    field: 'event.sha',
  });
  /* A digest of the event with one recorded value changed is neither digest the record can state. */
  const stated = structuredClone(earlier);
  if (stated.sourceEvidence?.status !== 'available') throw new Error('no evidence');
  stated.sourceEvidence.acceptedProjectionDigest = digest({
    ...lifecycle(),
    sha: 'f'.repeat(40),
  });
  expect(verifyNodeSourceEvidence(stated)).toMatchObject({
    status: 'refused',
    field: 'sourceEvidence.acceptedProjectionDigest',
  });
});

test('a record written by a newer node with additive future fields is proved, and tampering is still refused', async () => {
  const futureLifecycle = {
    ...lifecycle(),
    payload: {
      ...lifecycle().payload,
      futureAdditiveFlag: 'v-next',
      futureNested: { depth: 2 },
    },
  };
  const futureVerified = verifiedV4();
  const futureVerifiedRaw = {
    ...futureVerified,
    payload: {
      ...futureVerified.payload,
      futureAdditiveMetric: 99,
      candidate: {
        ...futureVerified.payload.candidate,
        futureCandidateNote: 'v-next',
      },
    },
  };
  const records = await pageOf([futureLifecycle, futureVerifiedRaw]);
  expect(records).toHaveLength(2);

  for (const record of records) {
    if (record.sourceEvidence?.status !== 'available') throw new Error('no evidence');
    const sourceRecord = record.sourceEvidence.source.record;
    /* Simulate a newer node that knew the additive fields and computed acceptedProjectionDigest with them. */
    const rawEventWithoutEnvelope = Object.fromEntries(
      Object.entries(sourceRecord).filter(
        ([key]) => key !== 'schemaVersion' && key !== 'cursor',
      ),
    );
    const newerWithRawDigest = structuredClone(record);
    if (newerWithRawDigest.sourceEvidence?.status !== 'available')
      throw new Error('no evidence');
    newerWithRawDigest.sourceEvidence.acceptedProjectionDigest = digest(
      rawEventWithoutEnvelope,
    );
    expect(verifyNodeSourceEvidence(newerWithRawDigest)).toMatchObject({
      status: 'proved',
      projectionDigest: digest(rawEventWithoutEnvelope),
    });

    /* Newer node that ALSO populated known defaults alongside additive fields. */
    const newerEventWithDefaults = structuredClone(record.event);
    const rawPayload = Reflect.get(rawEventWithoutEnvelope, 'payload');
    if (typeof rawPayload === 'object' && rawPayload !== null) {
      const mergedPayload = {
        ...newerEventWithDefaults.payload,
        ...Object.fromEntries(
          Object.entries(rawPayload).filter(
            ([key]) => !(key in newerEventWithDefaults.payload),
          ),
        ),
      };
      if (
        'candidate' in rawPayload &&
        typeof rawPayload.candidate === 'object' &&
        rawPayload.candidate !== null &&
        'candidate' in mergedPayload &&
        typeof mergedPayload.candidate === 'object' &&
        mergedPayload.candidate !== null
      ) {
        mergedPayload.candidate = {
          ...mergedPayload.candidate,
          ...Object.fromEntries(
            Object.entries(rawPayload.candidate).filter(
              ([key]) => !(key in mergedPayload.candidate),
            ),
          ),
        };
      }
      const newerWithDefaultsAndAdditive = {
        ...newerEventWithDefaults,
        payload: mergedPayload,
      };
      const newerPageRecord = structuredClone(record);
      if (newerPageRecord.sourceEvidence?.status !== 'available')
        throw new Error('no evidence');
      Reflect.set(newerPageRecord, 'event', newerWithDefaultsAndAdditive);
      newerPageRecord.sourceEvidence.acceptedProjectionDigest = digest(
        newerWithDefaultsAndAdditive,
      );
      expect(verifyNodeSourceEvidence(newerPageRecord)).toMatchObject({
        status: 'proved',
        projectionDigest: digest(newerWithDefaultsAndAdditive),
      });

      /* Tampering with a known field on the delivered event is still refused. */
      const tamperedEvent = structuredClone(newerPageRecord);
      Reflect.set(tamperedEvent.event, 'sha', 'f'.repeat(40));
      expect(verifyNodeSourceEvidence(tamperedEvent)).toMatchObject({
        status: 'refused',
        field: 'event.sha',
      });

      /* Tampering with acceptedProjectionDigest is still refused. */
      const tamperedDigest = structuredClone(newerPageRecord);
      if (tamperedDigest.sourceEvidence?.status !== 'available')
        throw new Error('no evidence');
      tamperedDigest.sourceEvidence.acceptedProjectionDigest = digest({
        ...newerWithDefaultsAndAdditive,
        sha: 'f'.repeat(40),
      });
      expect(verifyNodeSourceEvidence(tamperedDigest)).toMatchObject({
        status: 'refused',
        field: 'sourceEvidence.acceptedProjectionDigest',
      });
    }
  }
});

/*
 * A newer writer recorded an optional field (`payload.availability.slowAnswers`) that the node's
 * reader did not know yet: it delivered the projection without it and stated that event's digest.
 * The owner's record still carries the field, so a reader that knows it projects more than was
 * delivered, and the delivery is still the record's.
 */
test('a delivery from a node that did not know an optional recorded field is proved, and tampering is still refused', async () => {
  const measured = verifiedV4();
  const withSlowAnswers = {
    ...measured,
    payload: {
      ...measured.payload,
      availability: {
        status: 'measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: 0,
        resolution: { sampleIntervalMs: 300, slowestSampleMs: 2610 },
        coverage: {
          startedAt: '2026-10-10T13:04:00.000Z',
          finishedAt: '2026-10-10T13:05:00.000Z',
        },
        sampleCount: 5,
        readySamples: 5,
        unreadySamples: 0,
        slowAnswers: { samples: 3, slowestAnswerMs: 2610, deadlineMs: 300 },
        intervals: [],
      },
    },
  };
  const [record] = await pageOf([withSlowAnswers]);
  if (record?.sourceEvidence?.status !== 'available') throw new Error('no evidence');
  expect(record.sourceEvidence.source.record.payload).toMatchObject({
    availability: { slowAnswers: { samples: 3 } },
  });
  expect(verifyNodeSourceEvidence(record).status).toBe('proved');

  /* What the earlier node delivered: the event without the field, and that event's digest. */
  const older = structuredClone(record);
  if (older.sourceEvidence?.status !== 'available') throw new Error('no evidence');
  Reflect.deleteProperty(Reflect.get(older.event.payload, 'availability'), 'slowAnswers');
  older.sourceEvidence.acceptedProjectionDigest = digest(older.event);
  expect(older.sourceEvidence.acceptedProjectionDigest).not.toBe(
    record.sourceEvidence.acceptedProjectionDigest,
  );
  expect(verifyNodeSourceEvidence(older)).toMatchObject({
    status: 'proved',
    projectionDigest: digest(older.event),
  });

  /* A value of the older delivery changed, under the digest of what was recorded. */
  const altered = structuredClone(older);
  Reflect.set(altered.event, 'occurredAt', '2026-10-10T13:06:00.000Z');
  expect(verifyNodeSourceEvidence(altered)).toMatchObject({
    status: 'refused',
    field: 'event.occurredAt',
  });
  /* The same change with the digest of the changed event. */
  const restated = structuredClone(altered);
  if (restated.sourceEvidence?.status !== 'available') throw new Error('no evidence');
  restated.sourceEvidence.acceptedProjectionDigest = digest(restated.event);
  expect(verifyNodeSourceEvidence(restated)).toMatchObject({
    status: 'refused',
    field: 'sourceEvidence.acceptedProjectionDigest',
  });
  /* A field the owner never recorded, added to the older delivery. */
  const added = structuredClone(older);
  Reflect.set(added.event.payload, 'unrecordedNote', 'added');
  expect(verifyNodeSourceEvidence(added)).toMatchObject({
    status: 'refused',
    field: 'event.payload.unrecordedNote',
  });
  /* A required field cut from the older delivery. */
  const cut = structuredClone(older);
  Reflect.deleteProperty(cut.event, 'sha');
  expect(verifyNodeSourceEvidence(cut)).toMatchObject({
    status: 'refused',
    field: 'event.sha',
  });
  /* The older delivery under the digest of the whole projection: the digest is not the event's. */
  const mismatched = structuredClone(older);
  if (mismatched.sourceEvidence?.status !== 'available') throw new Error('no evidence');
  mismatched.sourceEvidence.acceptedProjectionDigest =
    record.sourceEvidence.acceptedProjectionDigest;
  expect(verifyNodeSourceEvidence(mismatched)).toMatchObject({
    status: 'refused',
    field: 'sourceEvidence.acceptedProjectionDigest',
  });
});
