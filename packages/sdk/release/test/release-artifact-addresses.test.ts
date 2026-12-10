import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseLifecycleReceiptSchema } from '../src/engine/outcome-schema.ts';
import { writeReleaseLifecycleReceipt } from '../src/engine/receipt.ts';
import { releaseReceiptArtifactPath } from '../src/engine/receipt-artifact.ts';
import { runRelease } from '../src/engine/release.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { opaque } from '../src/node/observation/release-identity.ts';
import { appendVerifiedReleaseEventFromReceipt } from '../src/release/verified-release-event.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function fixture() {
  const f = await createReleaseFixture();
  const project = boundReleaseProject({
    ...f.project,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
  });
  await runRelease(
    ReleaseOptionsSchema.parse({
      ...f.options,
      project,
      command: 'auto',
      invocationId: randomUUID(),
    }),
  );
  const catalogFile = path.join(f.root, 'catalog.json');
  const stateRoot = path.join(f.root, 'node-state');
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: project.id,
    deploymentId: 'primary',
    environment: 'production',
  };
  await writeFile(
    catalogFile,
    canonicalJson(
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
            registeredAt: new Date().toISOString(),
          },
        ],
      }),
    ),
  );
  const node = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  await node.reconcile();
  const page = await node.read({ limit: 500, includeSourceEvidence: true });
  if (page.status !== 'ok') throw new Error('fixture lane unavailable');
  return { ...f, node, page, stateRoot, catalogFile };
}

test('two attempts of the same SHA keep exact receipts independently of the latest SHA view', async () => {
  const f = await fixture();
  const first = f.page.records.find((record) => record.receiptReference);
  if (!first?.receiptReference) throw new Error('no receipt reference');
  const read = await f.node.readReceipt({ reference: first.receiptReference });
  if (read.status !== 'resolved' || read.result.status !== 'ok')
    throw new Error('no receipt');
  const receipt = ReleaseLifecycleReceiptSchema.parse(JSON.parse(read.result.bytes));
  const latestPath = path.join(
    f.runtimeRoot,
    'state/runtime/receipts',
    `${receipt.sha}.json`,
  );
  const second = { ...receipt, attemptId: randomUUID(), invocationId: randomUUID() };
  await writeReleaseLifecycleReceipt(latestPath, second);
  await appendVerifiedReleaseEventFromReceipt({
    runtimeRoot: f.runtimeRoot,
    receiptPath: latestPath,
  });
  await f.node.reconcile();
  const page = await f.node.read({ limit: 500 });
  if (page.status !== 'ok') throw new Error('missing second event');
  const secondEvent = page.records.find(
    (event) => event.attemptId === second.attemptId && event.receiptReference,
  );
  if (!secondEvent?.receiptReference) throw new Error('no second receipt');
  expect(await f.node.readReceipt({ reference: first.receiptReference })).toEqual(read);
  const secondRead = await f.node.readReceipt({
    reference: secondEvent.receiptReference,
  });
  expect(secondRead.status === 'resolved' && secondRead.result.status).toBe('ok');
  expect(
    secondRead.status === 'resolved' &&
      secondRead.result.status === 'ok' &&
      JSON.parse(secondRead.result.bytes).attemptId,
  ).toBe(second.attemptId);
  const exact = releaseReceiptArtifactPath(
    path.dirname(latestPath),
    receipt.attemptId,
    read.result.sha256,
  );
  await writeFile(exact, `${read.result.bytes}\n`);
  expect(await f.node.readReceipt({ reference: first.receiptReference })).toMatchObject({
    status: 'resolved',
    result: { status: 'digest-mismatch' },
  });
});

test('an overwritten legacy receipt is an explicit retention gap, never a different attempt', async () => {
  const f = await fixture();
  const first = f.page.records.find((record) => record.receiptReference);
  if (!first?.receiptReference) throw new Error('no receipt reference');
  const read = await f.node.readReceipt({ reference: first.receiptReference });
  if (read.status !== 'resolved' || read.result.status !== 'ok')
    throw new Error('no receipt');
  const receipt = ReleaseLifecycleReceiptSchema.parse(JSON.parse(read.result.bytes));
  const receiptsRoot = path.join(f.runtimeRoot, 'state/runtime/receipts');
  await writeReleaseLifecycleReceipt(path.join(receiptsRoot, `${receipt.sha}.json`), {
    ...receipt,
    attemptId: randomUUID(),
    invocationId: randomUUID(),
  });
  await rm(
    releaseReceiptArtifactPath(receiptsRoot, receipt.attemptId, read.result.sha256),
  );
  expect(await f.node.readReceipt({ reference: first.receiptReference })).toMatchObject({
    status: 'resolved',
    result: { status: 'expired-retention', reason: 'attempt-overwritten' },
  });
});

test('stable log references survive renumbering and legacy addresses require exact source relocation proof', async () => {
  const f = await fixture();
  const original = f.page.records.find(
    (record) => record.logReference && record.sourceEvidence?.source,
  );
  if (
    !original?.logReference ||
    !original.sourceEvidence?.source ||
    original.event.eventType !== 'release.lifecycle/v1' ||
    original.event.payload.logArtifact?.status !== 'available'
  )
    throw new Error('no log source');
  const artifactSha256 = original.event.payload.logArtifact.reference.sha256;
  const oldReference = opaque('nrl1', {
    cursor: original.cursor,
    identity: original.identity,
    owner: original.eventId,
    digest: artifactSha256,
  });
  const previous = await f.node.readLog({ reference: original.logReference });
  expect(previous.status === 'resolved' && previous.result.status).toBe('ok');
  const indexPath = path.join(f.stateRoot, 'index.json');
  const state = JSON.parse(await readFile(indexPath, 'utf8'));
  const record = state.records.find(
    (entry: { event?: { eventId: string } }) => entry.event?.eventId === original.eventId,
  );
  state.sequence += 100;
  record.event.sequence = state.sequence;
  record.event.cursor = opaque('nro1', {
    sequence: state.sequence,
    dedupeKey: record.dedupeKey,
  });
  state.expiredCursors.push(original.cursor);
  state.expiredReferences.push(oldReference);
  const moved = path.join(f.root, 'moved-runtime');
  await rename(f.runtimeRoot, moved);
  for (const entry of state.records)
    if (entry.runtimeRoot === f.runtimeRoot) entry.runtimeRoot = moved;
  await writeFile(indexPath, canonicalJson(state));
  const stable = await f.node.readLog({ reference: original.logReference });
  expect(stable.status === 'resolved' && stable.result).toEqual(
    previous.status === 'resolved' && previous.result,
  );
  expect(await f.node.readLog({ reference: oldReference })).toMatchObject({
    status: 'expired-reference',
  });
  const origin = {
    nodeCursor: original.cursor,
    identity: original.identity,
    ownerCursor: original.ownerCursor,
    eventId: original.eventId,
    sourceDigest: original.sourceEvidence.source.digest,
    artifactSha256,
  };
  const relocated = await f.node.readLog({ reference: oldReference, relocation: origin });
  expect(relocated).toMatchObject({
    status: 'resolved',
    reference: oldReference,
    relocation: { fromReference: oldReference, toReference: original.logReference },
    result: { status: 'ok' },
  });
  for (const foreign of [
    { ...origin, identity: { ...origin.identity, projectId: 'foreign' } },
    { ...origin, ownerCursor: 'v1-00000000000000000999' },
    { ...origin, artifactSha256: 'f'.repeat(64) },
    { ...origin, sourceDigest: '0'.repeat(64) },
  ])
    expect(
      await f.node.readLog({ reference: oldReference, relocation: foreign }),
    ).toMatchObject({ status: 'expired-reference' });
  expect(
    createHash('sha256')
      .update(canonicalJson(original.sourceEvidence.source.record))
      .digest('hex'),
  ).toBe(origin.sourceDigest);
});
