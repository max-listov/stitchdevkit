import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import type { ObservationEventInput } from '../src/node/observation/observation-event-input.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';
import { ReleaseLifecycleEventPayloadSchema } from '../src/release/lifecycle-events-contract.ts';

const tempRoot = temporaryRoots();

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'recovery-fixture',
  deploymentId: 'primary',
  environment: 'production',
};

function failedAttempt(recoveryReasons: string[]) {
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: randomUUID(),
    invocationId: randomUUID(),
    observation: identity,
    command: 'deploy',
    sha: 'a'.repeat(40),
    previousSha: null,
    currentSha: null,
    status: 'failed',
    stage: 'verify',
    startedAt: '2026-10-13T02:52:53.111Z',
    finishedAt: '2026-10-13T02:53:53.111Z',
    transitionAt: '2026-10-13T02:53:53.111Z',
    transitionOrdinal: 7,
    failureCount: 1,
    failureKind: 'Error',
    recovery: 'manual-required',
    recoverySteps: ['run the rollback by hand'],
    recoveryReasons,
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
}

async function read(events: ObservationEventInput[]) {
  const root = await tempRoot('recovery-reasons-');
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
            registeredAt: '2026-10-13T02:00:00.000Z',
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
  return await node.read();
}

test('a release that stopped at manual recovery is read with the reasons from the closed list', async () => {
  const event = projectLifecycleEventFromAttempt(
    failedAttempt(['database-changes-block-rollback', 'rollback-incomplete']),
  );
  if (!event) throw new Error('no event');
  const page = await read([event]);
  if (page.status !== 'ok') throw new Error('page unavailable');
  const delivered = page.records[0]?.event;
  expect(delivered?.eventType).toBe('release.lifecycle/v1');
  expect(delivered?.payload).toMatchObject({
    state: 'failed',
    recovery: 'manual-required',
    recoveryReasons: ['database-changes-block-rollback', 'rollback-incomplete'],
  });
});

test('a reason added after the reader was written is unrecognized, and the response is still read', () => {
  const attempt = failedAttempt(['rollback-incomplete']);
  const event = projectLifecycleEventFromAttempt(attempt);
  if (!event) throw new Error('no event');
  const newer = {
    ...event.payload,
    recoveryReasons: ['rollback-incomplete', 'a-reason-from-a-later-release'],
  };
  expect(ReleaseLifecycleEventPayloadSchema.parse(newer).recoveryReasons).toEqual([
    'rollback-incomplete',
    'unrecognized',
  ]);
});

test('an event written before the field existed reads with no recovery and no reasons', () => {
  const event = projectLifecycleEventFromAttempt(failedAttempt([]));
  if (!event) throw new Error('no event');
  const { recovery: _recovery, recoveryReasons: _reasons, ...earlier } = event.payload;
  expect(ReleaseLifecycleEventPayloadSchema.parse(earlier)).toMatchObject({
    recovery: null,
    recoveryReasons: [],
  });
});
