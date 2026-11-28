import { describe, expect, test } from 'bun:test';
import {
  appendObservationEvent,
  appendPublicationEvent,
  projectPublicationEventsFromTransaction,
  sealReleaseIntentDeclaration,
} from 'stitchdevkit/release';
import { appendProjectedRuns, runReleaseLedger } from '../scripts/release-ledger.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/**
 * A tool cannot ask its consumers to publish their runs somewhere it does not
 * publish its own. The canonical transaction has recorded nine stages with
 * timestamps since the day it was written, in a lane the ledger never read.
 */
const tempRoot = temporaryRoots();

/** What the publishing transaction knew of its release and the canonical lane does not keep. */
const PUBLISHER_INTENT = sealReleaseIntentDeclaration({
  schemaVersion: 2,
  provenance: { kind: 'human-authored', declaredAt: '2026-08-23T08:31:00.000Z' },
  purpose: { status: 'declared', text: 'feat(release): the release this run published' },
  workItems: { status: 'not-provided' },
  workItemTransitions: { status: 'unknown', reason: 'not-declared' },
});

describe('this project reads its own ledger', () => {
  test('an empty ledger says what would fill it rather than nothing', async () => {
    const root = await tempRoot('devkit-ledger-');
    let printed = '';

    const code = await runReleaseLedger(['--read', '--root', root], (value) => {
      printed = value;
    });

    expect(code).toBe(0);
    expect(printed).toContain('no publication runs recorded');
  });

  test('a recorded run reads back as one line an operator can act on', async () => {
    const root = await tempRoot('devkit-ledger-');
    await appendPublicationEvent({
      root,
      run: {
        identity: {
          schemaVersion: 1,
          kind: 'publication',
          projectId: 'example-project',
          registry: 'internal-origin',
          packageName: 'suite',
        },
        invocationId: '50000000-0000-4000-8000-000000000005',
        sha: 'b'.repeat(40),
        version: '0.51.0',
        tag: 'v0.51.0',
        plannedStages: ['candidate-sealed', 'release-verified'],
      },
      transition: {
        stage: 'release-verified',
        state: 'verified',
        transitionOrdinal: 2,
        occurredAt: '2026-08-26T09:00:00.000Z',
      },
    });
    let printed = '';

    await runReleaseLedger(['--read', '--root', root], (value) => {
      printed = value;
    });

    expect(printed).toContain('suite@0.51.0 → internal-origin');
  });

  /**
   * The canonical transaction already recorded nine stages with timestamps, a
   * run id, a version and a commit. Projecting them claims nothing new, and
   * projecting them twice claims nothing at all.
   */
  test('the transaction projects into runs, and projecting again writes nothing', async () => {
    const root = await tempRoot('devkit-ledger-');
    const events = [
      {
        invocationId: '60000000-0000-4000-8000-000000000006',
        version: '0.51.0',
        candidateSha: 'c'.repeat(40),
        stage: 'gates-running',
        occurredAt: '2026-08-26T09:00:00.000Z',
        plannedStages: ['candidate-sealed', 'gates-running', 'release-verified'],
        terminalOutcome: null,
      },
      {
        invocationId: '60000000-0000-4000-8000-000000000006',
        version: '0.51.0',
        candidateSha: 'c'.repeat(40),
        stage: 'release-verified',
        occurredAt: '2026-08-26T09:04:00.000Z',
        plannedStages: ['candidate-sealed', 'gates-running', 'release-verified'],
        terminalOutcome: 'release-verified',
      },
    ];
    const said: string[] = [];

    await appendProjectedRuns({ root, events, write: (value) => said.push(value) });
    await appendProjectedRuns({ root, events, write: (value) => said.push(value) });

    /*
     * Two stages are two transitions, both written by the first run and neither by
     * the second, which still names the same last cursor: the cursor says where the
     * journal ends, `appended` says whether this run moved it. Idempotence is the
     * journal's own guarantee by `eventId`, and checking it here a second time is
     * what made the first real run of this command never finish.
     */
    const first = JSON.parse(said[0] ?? '{}');
    expect(first).toMatchObject({ projected: 2, transitions: 2, appended: 2 });
    const second = JSON.parse(said[1] ?? '{}');
    expect(second).toMatchObject({ projected: 2, transitions: 2, appended: 0 });
    expect(second.lastCursor).toBe(first.lastCursor);
    let printed = '';
    await runReleaseLedger(['--read', '--root', root], (value) => {
      printed = value;
    });
    expect(printed).toContain('devkit@0.51.0 → internal-origin');
  });

  /**
   * Runs recorded before the publication identity was renamed, by a publisher that knew more than
   * the canonical lane keeps and less than the projection carries today, keep the event ids their
   * projection carries now. They are the same transitions: recognised and left as written, while a
   * run the journal does not hold is appended under the identity of today.
   */
  test('a run recorded under the earlier identity and payload is the same run, not a collision', async () => {
    const root = await tempRoot('devkit-ledger-');
    const run = (invocationId: string) => ({
      invocationId,
      version: '0.17.17',
      candidateSha: 'e'.repeat(40),
      stage: 'candidate-sealed',
      occurredAt: '2026-08-23T08:31:14.000Z',
      plannedStages: ['candidate-sealed', 'release-verified'],
      terminalOutcome: null,
    });
    const earlier = run('70000000-0000-4000-8000-000000000007');
    for (const event of projectPublicationEventsFromTransaction({
      identity: {
        schemaVersion: 1,
        kind: 'publication',
        projectId: 'devkit',
        registry: 'internal-origin',
        packageName: 'suite',
      },
      events: [{ ...earlier, releaseIntent: PUBLISHER_INTENT }],
    })) {
      const { coordination: _added, ...evidence } = event.payload.evidence;
      const { releaseContent: _later, ...payload } = event.payload;
      await appendObservationEvent(root, {
        ...event,
        payload: { ...payload, evidence },
      });
    }
    const said: string[] = [];

    const repeated = { ...earlier, occurredAt: '2026-08-23T08:31:14.014Z' };
    const later = run('80000000-0000-4000-8000-000000000008');

    await appendProjectedRuns({
      root,
      events: [
        repeated,
        earlier,
        later,
        { ...later, occurredAt: '2026-08-23T09:00:00.000Z' },
      ],
      write: (value) => said.push(value),
    });

    expect(JSON.parse(said[0] ?? '{}')).toMatchObject({
      projected: 4,
      transitions: 2,
      recordedInAnEarlierForm: 1,
      appended: 1,
    });
    let printed = '';
    await runReleaseLedger(['--read', '--root', root], (value) => {
      printed = value;
    });
    expect(printed).toContain('suite@0.17.17 → internal-origin');
    expect(printed).toContain('devkit@0.17.17 → internal-origin');

    await expect(
      appendProjectedRuns({
        root,
        events: [{ ...earlier, occurredAt: '2026-08-23T08:32:00.000Z' }],
        write: () => {},
      }),
    ).rejects.toThrow('is recorded with facts no observation of it states');
  });
});
