import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import {
  appendObservationEvent,
  readObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { roots } from '../src/node/observation/observation-journal-layout.ts';
import {
  ObservationSourceEvidenceSchema,
  observationSourceEvidence,
} from '../src/node/observation/observation-source-evidence.ts';
import { NodeReleaseObservationPageSchema } from '../src/node/observation/release-contract.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { verifyNodeSourceEvidence } from '../src/node/observation/source-evidence-verification.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
  type PublicationTransition,
} from '../src/publication/observation.ts';

const tempRoot = temporaryRoots();

test('a publication retry preserves its original occurrence and still refuses altered evidence', async () => {
  const root = await tempRoot('publication-source-retry-');
  const run: PublicationRunDeclaration = {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'fixture',
      registry: 'npm',
      packageName: '@example/package',
    },
    invocationId: randomUUID(),
    sha: 'a'.repeat(40),
    version: '1.2.3',
    plannedStages: ['publish'],
  };
  const transition: PublicationTransition = {
    stage: 'publish',
    state: 'verified',
    transitionOrdinal: 1,
    occurredAt: '2026-10-10T10:00:00.000Z',
    durationMs: 100,
  };
  const first = await appendPublicationEvent({ root, run, transition });
  expect(
    await appendPublicationEvent({
      root,
      run,
      transition: { ...transition, occurredAt: '2026-10-10T10:00:01.000Z' },
    }),
  ).toEqual(first);
  await expect(
    appendPublicationEvent({ root, run, transition: { ...transition, durationMs: 101 } }),
  ).rejects.toThrow('Observation source evidence collision');
  await expect(
    appendPublicationEvent({ root, run: { ...run, sha: 'b'.repeat(40) }, transition }),
  ).rejects.toThrow('Observation source evidence collision');
});

function sourceEvent() {
  const observation: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'source-evidence-fixture',
    deploymentId: 'primary',
    environment: 'production',
  };
  return {
    eventId: `release-lifecycle-${'a'.repeat(64)}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: '2026-10-10T13:00:00.000Z',
    observation,
    invocationId: '10000000-0000-4000-8000-000000000001',
    attemptId: null,
    sha: 'a'.repeat(40),
    futureEnvelope: { generation: 1 },
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'operator',
      state: 'running',
      operatorStage: 'repository',
      productionStage: null,
      transitionOrdinal: 1,
      evidence: { kind: 'result', path: null },
      futureEvidence: { measured: 1 },
    },
  };
}

test('the journal refuses changed source evidence under a retained event ID', async () => {
  const root = await tempRoot('observation-source-evidence-');
  const first = sourceEvent();
  const recorded = await appendObservationEvent(root, first);
  expect(await appendObservationEvent(root, first)).toEqual(recorded);
  await expect(
    appendObservationEvent(root, {
      ...first,
      payload: { ...first.payload, futureEvidence: { measured: 2 } },
    }),
  ).rejects.toThrow('Observation source evidence collision');
  await expect(
    appendObservationEvent(root, { ...first, sha: 'b'.repeat(40) }),
  ).rejects.toThrow('Observation source evidence collision');
});

async function fixture() {
  const root = await tempRoot('node-source-evidence-');
  const owner = path.join(root, 'owner');
  const stateRoot = path.join(root, 'node');
  const catalogFile = path.join(root, 'catalog.json');
  const source = sourceEvent();
  await appendObservationEvent(owner, source);
  await writeFile(
    catalogFile,
    canonicalJson(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity: source.observation,
            runtimeRoot: owner,
            targets: [],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: source.occurredAt,
          },
        ],
      }),
    ),
  );
  const exporter = () => createNodeReleaseObservationExporter({ stateRoot, catalogFile });
  const node = exporter();
  await node.reconcile();
  const page = await node.read({ includeSourceEvidence: true });
  if (page.status !== 'ok' || !page.records[0]) throw new Error('missing node event');
  return { root, owner, stateRoot, catalogFile, node, exporter, first: page.records[0] };
}

test('journal to public node read preserves complete JSON and independently verifiable source hash', async () => {
  const f = await fixture();
  const evidence = f.first.sourceEvidence;
  if (evidence?.status !== 'available') throw new Error('missing source evidence');
  expect(evidence.source.record.futureEnvelope).toEqual({ generation: 1 });
  expect(evidence.source.record.payload).toMatchObject({
    futureEvidence: { measured: 1 },
  });
  expect(evidence.source.digest).toBe(
    createHash('sha256').update(canonicalJson(evidence.source.record)).digest('hex'),
  );
  const journal = await readObservationJournal({ runtimeRoot: f.owner });
  if (journal.status !== 'ok') throw new Error('journal unavailable');
  expect(journal.sourceRecords[0]).toEqual(evidence.source.record);
  const defaultPage = await f.node.read();
  expect(defaultPage.status === 'ok' && defaultPage.records[0]).not.toHaveProperty(
    'sourceEvidence',
  );
  expect(
    ObservationSourceEvidenceSchema.safeParse({
      ...evidence.source,
      digest: '0'.repeat(64),
    }).success,
  ).toBe(false);
  expect(
    ObservationSourceEvidenceSchema.safeParse({
      ...evidence.source,
      ownerCursor: 'v1-00000000000000000999',
    }).success,
  ).toBe(false);
  expect(
    NodeReleaseObservationPageSchema.safeParse({
      schema: 'node-release-observation-page/v1',
      status: 'ok',
      byteLength: 1,
      nextCursor: f.first.cursor,
      records: [{ ...f.first, identity: { ...f.first.identity, projectId: 'foreign' } }],
    }).success,
  ).toBe(false);
});

test('older index rewrite, restart and full rebuild cannot replace the first source digest', async () => {
  const f = await fixture();
  const file = path.join(f.stateRoot, 'index.json');
  const state = JSON.parse(await readFile(file, 'utf8'));
  delete state.records[0].event.event.payload.liveLogReference;
  await writeFile(file, canonicalJson(state));
  await f.exporter().reconcile();
  let page = await f.exporter().read({ includeSourceEvidence: true });
  expect(page.status === 'ok' && page.records[0]?.sourceEvidence).toEqual(
    f.first.sourceEvidence,
  );
  await rm(file);
  await f.exporter().reconcile();
  page = await f.exporter().read({ includeSourceEvidence: true });
  expect(page.status === 'ok' && page.records[0]?.sourceEvidence).toEqual(
    f.first.sourceEvidence,
  );
});

test('a changed owner record produces a collision control and keeps the accepted bytes and digest', async () => {
  const f = await fixture();
  const entries = roots(f.owner).entries;
  const entry = path.join(entries, `${f.first.ownerCursor}.json`);
  const raw = JSON.parse(await readFile(entry, 'utf8'));
  raw.payload.futureEvidence.measured = 2;
  await writeFile(entry, canonicalJson(raw));
  const indexFile = path.join(f.stateRoot, 'index.json');
  const state = JSON.parse(await readFile(indexFile, 'utf8'));
  Object.values(state.checkpoints).forEach((checkpoint) => {
    if (typeof checkpoint === 'object' && checkpoint !== null)
      Object.assign(checkpoint, { ownerCursor: null });
  });
  await writeFile(indexFile, canonicalJson(state));
  expect((await f.exporter().reconcile()).appendedRecords).toBe(1);
  const accepted = await f.node.read({ includeSourceEvidence: true });
  expect(accepted.status === 'ok' && accepted.records[0]).toEqual(f.first);
  const collision = await f.node.read({ after: f.first.cursor });
  if (collision.status !== 'corrupt-record') throw new Error('expected collision');
  expect(collision.reason).toBe('source-evidence-collision');
  expect(collision.collision?.receivedDigest).toBe(observationSourceEvidence(raw).digest);
  expect(collision.collision?.acceptedDigest).not.toBe(
    collision.collision?.receivedDigest,
  );
});

test('legacy projections are certified only when reproduced exactly', async () => {
  const f = await fixture();
  await rm(path.join(f.stateRoot, 'source-evidence'), { recursive: true });
  await f.exporter().reconcile();
  let page = await f.node.read({ includeSourceEvidence: true });
  expect(page.status === 'ok' && page.records[0]?.sourceEvidence?.status).toBe(
    'available',
  );
  await rm(path.join(f.stateRoot, 'source-evidence'), { recursive: true });
  const file = path.join(f.stateRoot, 'index.json');
  const state = JSON.parse(await readFile(file, 'utf8'));
  delete state.records[0].event.event.payload.liveLogReference;
  await writeFile(file, canonicalJson(state));
  await f.exporter().reconcile();
  page = await f.node.read({ includeSourceEvidence: true });
  expect(page.status === 'ok' && page.records[0]?.sourceEvidence).toMatchObject({
    status: 'unproven',
    reason: 'projection-mismatch',
  });
});

/*
 * `unproven` was the verdict of the node that wrote it. An owner record that this release's
 * projection reproduces exactly, and a source the artifact already holds, make it `available`; the
 * mismatch above, which this release does not reproduce, stays.
 */
test('an artifact written unproven by an earlier node becomes available when this release reproduces what the node accepted', async () => {
  const f = await fixture();
  await rm(path.join(f.stateRoot, 'source-evidence'), { recursive: true });
  const file = path.join(f.stateRoot, 'index.json');
  const original = await readFile(file, 'utf8');
  const state = JSON.parse(original);
  delete state.records[0].event.event.payload.liveLogReference;
  await writeFile(file, canonicalJson(state));
  await f.exporter().reconcile();
  let page = await f.node.read({ includeSourceEvidence: true });
  expect(page.status === 'ok' && page.records[0]?.sourceEvidence?.status).toBe(
    'unproven',
  );
  /* The control: while the accepted event still differs, the verdict does not move. */
  await f.exporter().reconcile();
  page = await f.node.read({ includeSourceEvidence: true });
  expect(page.status === 'ok' && page.records[0]?.sourceEvidence?.status).toBe(
    'unproven',
  );
  /* The accepted event is the one this release projects: the same artifact is now proved. */
  await writeFile(file, original);
  await f.exporter().reconcile();
  page = await f.node.read({ includeSourceEvidence: true });
  if (page.status !== 'ok') throw new Error('page unavailable');
  expect(page.records[0]?.sourceEvidence).toMatchObject({
    status: 'available',
    provenance: 'reconstructed',
  });
  expect(verifyNodeSourceEvidence(page.records[0]).status).toBe('proved');
});

test('rebuilding an index still exposes a changed source as a collision against immutable evidence', async () => {
  const f = await fixture();
  const entry = path.join(roots(f.owner).entries, `${f.first.ownerCursor}.json`);
  const raw = JSON.parse(await readFile(entry, 'utf8'));
  raw.payload.futureEvidence.measured = 2;
  await writeFile(entry, canonicalJson(raw));
  await rm(path.join(f.stateRoot, 'index.json'));
  await f.exporter().reconcile();
  expect(await f.exporter().read({ includeSourceEvidence: true })).toMatchObject({
    status: 'corrupt-record',
    reason: 'source-evidence-collision',
    collision: {
      acceptedDigest: f.first.sourceEvidence?.source?.digest,
      receivedDigest: observationSourceEvidence(raw).digest,
    },
  });
});

test('a source whose evidence is unavailable stays unproven until its exact owner can be read', async () => {
  const f = await fixture();
  await rm(path.join(f.stateRoot, 'source-evidence'), { recursive: true });
  const moved = `${f.owner}-away`;
  await rename(f.owner, moved);
  await f.exporter().reconcile();
  let page = await f.node.read({ includeSourceEvidence: true });
  expect(page.status === 'ok' && page.records[0]?.sourceEvidence).toEqual({
    status: 'unproven',
    reason: 'source-evidence-unavailable',
  });
  await rename(moved, f.owner);
  await f.exporter().reconcile();
  page = await f.node.read({ includeSourceEvidence: true });
  expect(page.status === 'ok' && page.records[0]?.sourceEvidence?.status).toBe(
    'available',
  );
});

test('a corrupted evidence artifact is a typed refusal, and compaction removes only expired proof', async () => {
  const f = await fixture();
  const directory = path.join(f.stateRoot, 'source-evidence');
  const [name] = await readdir(directory);
  if (!name) throw new Error('no source artifact');
  const file = path.join(directory, name);
  const bytes = await readFile(file, 'utf8');
  const artifact = JSON.parse(bytes);
  artifact.evidence.source.digest = 'f'.repeat(64);
  await writeFile(file, canonicalJson(artifact));
  expect(await f.node.read({ includeSourceEvidence: true })).toMatchObject({
    status: 'corrupt-record',
    reason: 'source-evidence-invalid',
  });
  await writeFile(file, bytes);
  expect((await f.node.compact(1)).discarded).toBe(0);
  expect(await readdir(directory)).toEqual([name]);
  expect((await f.node.compact(0)).discarded).toBe(1);
  expect(await readdir(directory)).toEqual([]);
});
