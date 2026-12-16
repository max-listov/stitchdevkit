import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../src/contract/observation.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { runObservationJournalResealCli } from '../src/node/observation/journal-reseal-cli.ts';
import {
  appendObservationEvent,
  readObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { recordOperatorOutcomes } from '../src/node/observation/operator-outcome-record.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { projectLifecycleEventFromOperatorOutcome } from '../src/release/lifecycle-events.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import {
  GATE_WORKSPACE_REFUSAL,
  refusedOperatorOutcome,
} from './fixtures/operator-outcome.ts';

const tempRoot = temporaryRoots();

function identity(projectId: string): ReleaseObservationIdentity {
  return ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId,
    deploymentId: 'primary',
    environment: 'production',
  });
}

const site = identity('site');

/** The record a refused release from the operator's machine carries to the node. */
async function operatorRecord(observation: ReleaseObservationIdentity) {
  const { result, finished } = await refusedOperatorOutcome({
    root: await tempRoot('operator-outcome-stream-'),
    observation,
  });
  const event = projectLifecycleEventFromOperatorOutcome({ result, finished });
  if (!event) throw new Error('a refusal before production is an operator outcome');
  return { result, finished, event };
}

function delivery(...events: unknown[]) {
  return { schema: 'release-operator-outcomes/v1', events };
}

async function recordsOf(runtimeRoot: string) {
  const page = await readObservationJournal({ runtimeRoot, limit: 500 });
  if (page.status !== 'ok') throw new Error(`journal ${page.status}`);
  return page.records;
}

/** A production transition of the deployment, the kind only the engine writes. */
function productionTransition(observation: ReleaseObservationIdentity, ordinal: number) {
  return ReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${createHash('sha256').update(`production-${ordinal}`).digest('hex')}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: `2026-11-12T0${ordinal}:00:00.000Z`,
    observation,
    invocationId: `30000000-0000-4000-8000-00000000000${ordinal}`,
    attemptId: `40000000-0000-4000-8000-00000000000${ordinal}`,
    sha: 'a'.repeat(40),
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'production',
      state: 'running',
      operatorStage: null,
      productionStage: 'sync',
      transitionOrdinal: ordinal,
      evidence: { kind: 'attempt', path: null },
      logArtifact: null,
    },
  });
}

describe('a node taking an operator outcome', () => {
  test('writes it once with the refusal, the phase and the time the operator saw, and takes it again as the same record', async () => {
    const runtimeRoot = await tempRoot('operator-outcome-runtime-');
    const { result, event } = await operatorRecord(site);
    const first = await recordOperatorOutcomes({
      runtimeRoot,
      identity: site,
      stateRoot: null,
      delivery: delivery(event),
    });
    expect(first.outcomes).toEqual([
      { eventId: event.eventId, status: 'appended', cursor: 'v1-00000000000000000001' },
    ]);
    const again = await recordOperatorOutcomes({
      runtimeRoot,
      identity: site,
      stateRoot: null,
      delivery: delivery(event),
    });
    expect(again.outcomes).toEqual([
      { eventId: event.eventId, status: 'replayed', cursor: 'v1-00000000000000000001' },
    ]);
    const records = await recordsOf(runtimeRoot);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      invocationId: result.invocationId,
      attemptId: null,
      occurredAt: result.finishedAt,
      payload: {
        phase: 'operator',
        state: 'failed',
        productionStage: null,
        processActivation: null,
        recovery: null,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        operatorOutcome: {
          outcome: 'refused-before-production',
          productionTouched: false,
          stoppedAt: { phase: 'local' },
          failure: {
            code: 'gate-workspace-would-not-fit',
            message: GATE_WORKSPACE_REFUSAL,
          },
          downtimeMs: null,
          nextAction: 'fix-and-retry',
        },
      },
    });
  });

  test('refuses what is not an operator outcome of its deployment, and writes nothing of it', async () => {
    const runtimeRoot = await tempRoot('operator-outcome-runtime-');
    const { event } = await operatorRecord(site);
    const foreign = (await operatorRecord(identity('chat'))).event;
    const answer = await recordOperatorOutcomes({
      runtimeRoot,
      identity: site,
      stateRoot: null,
      delivery: delivery(foreign, productionTransition(site, 1), { not: 'an event' }),
    });
    expect(answer.outcomes.map((outcome) => [outcome.status, outcome.eventId])).toEqual([
      ['refused', foreign.eventId],
      ['refused', productionTransition(site, 1).eventId],
      ['refused', null],
    ]);
    expect(
      answer.outcomes.map((outcome) =>
        'detail' in outcome ? outcome.detail.split(':')[0] : null,
      ),
    ).toEqual([
      'operator-outcome-identity-differs',
      'operator-outcome-not-operator',
      'operator-outcome-unreadable',
    ]);
    /* A deployment that names none takes nothing from the operator either. */
    const unobserved = await recordOperatorOutcomes({
      runtimeRoot,
      identity: null,
      stateRoot: null,
      delivery: delivery(event),
    });
    expect(unobserved.outcomes[0]).toMatchObject({
      status: 'refused',
      detail: expect.stringMatching(/^operator-outcome-unobserved:/),
    });
    expect(await recordsOf(runtimeRoot)).toHaveLength(0);
  });

  test('does not write into a journal it read further than it reaches, and does once its owner sealed the loss', async () => {
    const root = await tempRoot('operator-outcome-node-');
    const stateRoot = path.join(root, 'observation');
    const catalogFile = path.join(root, 'catalog.json');
    const siteRoot = path.join(root, 'site');
    await mkdir(siteRoot);
    await writeFile(
      catalogFile,
      canonicalJson(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [
            {
              identity: site,
              runtimeRoot: siteRoot,
              targets: [],
              routes: [],
              releases: [],
              ownedSystemdTargets: [],
              registeredAt: '2026-11-12T00:00:00.000Z',
            },
          ],
        }),
      ),
    );
    const exporter = createNodeReleaseObservationExporter({ stateRoot, catalogFile });
    for (const ordinal of [1, 2, 3])
      await appendObservationEvent(siteRoot, productionTransition(site, ordinal));
    await exporter.reconcile();
    /* The root is removed and begun again: the node read three records, the journal holds none. */
    await rm(siteRoot, { recursive: true });
    await mkdir(siteRoot);

    const { event } = await operatorRecord(site);
    const refused = await recordOperatorOutcomes({
      runtimeRoot: siteRoot,
      identity: site,
      stateRoot,
      delivery: delivery(event),
    });
    expect(refused.outcomes).toEqual([
      {
        eventId: event.eventId,
        status: 'journal-regressed',
        detail: expect.stringContaining(
          'observation-journal-reseal --project site --deployment primary --environment production',
        ),
      },
    ]);
    expect(await recordsOf(siteRoot)).toHaveLength(0);

    /* The loss is still there to be sealed: the record did not carry the journal back to the cursor. */
    const said: string[] = [];
    expect(
      await runObservationJournalResealCli({
        args: [
          '--project',
          'site',
          '--deployment',
          'primary',
          '--environment',
          'production',
        ],
        stateRoot,
        catalogFile,
        write: (line) => said.push(line),
      }),
    ).toBe(0);
    expect(said[0]).toStartWith(
      '✓ sealed what the node read through v1-00000000000000000003',
    );
    const delivered = await recordOperatorOutcomes({
      runtimeRoot: siteRoot,
      identity: site,
      stateRoot,
      delivery: delivery(event),
    });
    expect(delivered.outcomes).toEqual([
      { eventId: event.eventId, status: 'appended', cursor: 'v1-00000000000000000001' },
    ]);
  });
});
