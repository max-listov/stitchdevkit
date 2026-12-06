import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  type HostAppsCatalog,
  HostAppsCatalogSchema,
} from '../src/host-apps/contract.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';

const tempRoot = temporaryRoots();

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'application-001',
  deploymentId: 'primary',
  environment: 'production',
};

function lifecycle(ordinal: number) {
  return ReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${createHash('sha256').update(`walk-${ordinal}`).digest('hex')}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: new Date(1_780_000_000_000 + ordinal).toISOString(),
    observation: identity,
    invocationId: `10000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`,
    attemptId: null,
    sha: String(ordinal).padStart(40, '0'),
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'operator',
      state: 'running',
      operatorStage: 'repository',
      productionStage: null,
      transitionOrdinal: ordinal,
      evidence: { kind: 'result', path: null },
      logArtifact: null,
    },
  });
}

async function fixture() {
  const root = await tempRoot('devkit-journal-walk-');
  const catalogFile = path.join(root, 'catalog.json');
  const stateRoot = path.join(root, 'node-state');
  const runtimeRoot = path.join(root, 'application');
  await mkdir(runtimeRoot, { recursive: true });
  await appendObservationEvent(runtimeRoot, lifecycle(1));
  const deployments: HostAppsCatalog['deployments'] = [
    {
      identity,
      runtimeRoot,
      targets: [],
      routes: [],
      releases: [],
      ownedSystemdTargets: [],
      registeredAt: '2026-08-24T00:00:00.000Z',
    },
  ];
  await writeFile(
    catalogFile,
    `${JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments,
      }),
    )}\n`,
  );
  return {
    runtimeRoot,
    entries: path.join(runtimeRoot, 'state', 'runtime', 'observation', 'entries'),
    exporter: createNodeReleaseObservationExporter({ catalogFile, stateRoot }),
  };
}

describe('a journal that has not moved is not walked again', () => {
  /*
   * The walk is a directory listing plus a retention read per source per pass,
   * and on a live node it happened seven times per six seconds while learning
   * nothing: about 90 ms of CPU for a read request with no new observations in
   * it. What makes the skip safe is that appending changes the entries directory
   * and compacting changes the retention file, so an unchanged pair cannot hide
   * an answer — which is exactly what this test forces it to do, by appending a
   * record and then putting the directory's timestamp back. A pass that walked
   * anyway would see that record; a pass that trusts the timestamp cannot.
   */
  test('an unchanged journal is skipped, and a changed one is read', async () => {
    const source = await fixture();
    const pinned = new Date(1_780_000_100_000);
    await utimes(source.entries, pinned, pinned);
    expect((await source.exporter.reconcile()).appendedRecords).toBe(1);

    /* A real record, hidden behind a timestamp that says nothing happened. */
    await appendObservationEvent(source.runtimeRoot, lifecycle(2));
    await utimes(source.entries, pinned, pinned);
    const quiet = await source.exporter.reconcile();
    expect(quiet.inspectedSources).toBe(1);
    expect(quiet.appendedRecords).toBe(0);

    /* And the moment the journal admits it moved, the record arrives. */
    const moved = new Date(1_780_000_200_000);
    await utimes(source.entries, moved, moved);
    expect((await source.exporter.reconcile()).appendedRecords).toBe(1);
  });
});
