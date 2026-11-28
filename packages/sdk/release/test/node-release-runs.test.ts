import { describe, expect, test } from 'bun:test';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  type NodeReleaseObservationEvent,
  NodeReleaseObservationEventSchema,
  type NodeReleaseObservationPage,
  NodeReleaseObservationPageSchema,
} from '../src/node/observation/release-contract.ts';
import { describeNodeReleaseRun, foldNodeReleaseRuns } from '../src/node/release/runs.ts';
import { runNodeReleaseRunsRead } from '../src/node/release/runs-read-cli.ts';

const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'primary',
  environment: 'production',
};

const SHA = 'a'.repeat(40);
const INVOCATION = 'e124ba8c-bbf5-4e52-8c11-436cc30279b0';
const ATTEMPT = '68ade986-68e1-4540-93fc-1fc0ba46cb1f';

function cursor(index: number): string {
  return `nro1_${String(index).padStart(43, 'A')}`;
}

/** The lane's own event id shape: the digest is what makes a retry idempotent. */
function eventId(index: number): string {
  return `release-lifecycle-${String(index).padStart(64, '0')}`;
}

function lifecycle(input: {
  index: number;
  state: string;
  stage: string;
  ordinal: number;
  occurredAt: string;
  invocationId?: string;
}): NodeReleaseObservationEvent {
  return NodeReleaseObservationEventSchema.parse({
    schema: 'node-release-observation-event/v1',
    sequence: input.index,
    cursor: cursor(input.index),
    identity: IDENTITY,
    ownerCursor: `v1-${String(input.index).padStart(20, '0')}`,
    eventId: eventId(input.index),
    invocationId: input.invocationId ?? INVOCATION,
    attemptId: ATTEMPT,
    sha: SHA,
    event: {
      eventId: eventId(input.index),
      eventType: 'release.lifecycle/v1',
      occurredAt: input.occurredAt,
      observation: IDENTITY,
      invocationId: input.invocationId ?? INVOCATION,
      attemptId: ATTEMPT,
      sha: SHA,
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'production',
        state: input.state,
        operatorStage: null,
        productionStage: input.stage,
        transitionOrdinal: input.ordinal,
        plannedStages: [
          'sync',
          'prepare',
          'migrate',
          'build',
          'preflight',
          'candidate',
          'activate',
          'verify',
          'cleanup',
        ],
        evidence: { kind: 'attempt', path: null },
        logArtifact: null,
        abandonment: null,
      },
    },
    receiptReference: null,
    logReference: null,
  });
}

function okPage(
  records: NodeReleaseObservationEvent[],
  nextCursor: string,
): NodeReleaseObservationPage {
  return NodeReleaseObservationPageSchema.parse({
    schema: 'node-release-observation-page/v1',
    status: 'ok',
    records,
    byteLength: JSON.stringify(records).length,
    nextCursor,
  });
}

describe('what a node believes about the runs in its own lane', () => {
  test('application stop/ready evidence cannot mark a release verified or overwrite its content', () => {
    const running = lifecycle({
      index: 1,
      state: 'running',
      stage: 'prepare',
      ordinal: 2,
      occurredAt: '2026-08-26T12:04:04.000Z',
    });
    const id = `application-stop-ready-${'b'.repeat(64)}`;
    const stopReady = NodeReleaseObservationEventSchema.parse({
      ...running,
      sequence: 2,
      cursor: cursor(2),
      eventId: id,
      ownerCursor: 'v1-00000000000000000002',
      event: {
        ...running.event,
        eventId: id,
        eventType: 'application.stop-ready/v1',
        occurredAt: '2026-08-26T12:04:05.000Z',
        payload: {
          schema: 'application-stop-ready-evidence/v1',
          status: 'unknown',
          reason: 'not-exported',
          durationMs: null,
          processName: 'example-worker',
          role: 'worker',
          termination: 'unknown',
          predecessor: null,
          successor: null,
          notices: [],
        },
      },
    });
    expect(foldNodeReleaseRuns([stopReady])).toEqual([]);
    expect(foldNodeReleaseRuns([running, stopReady])).toMatchObject([
      { state: 'running', verified: false, events: 1, lastCursor: running.cursor },
    ]);
  });
  /*
   * The case this exists for. A consumer page showed a run stopped at stage two
   * of nine with a timer past forty minutes, while the node held every one of
   * its events and the last was terminal. Both sides folded the same journal;
   * only one of them could be asked what it concluded.
   */
  test('answers whether a run finished, and at which cursor', () => {
    const runs = foldNodeReleaseRuns([
      lifecycle({
        index: 1,
        state: 'running',
        stage: 'prepare',
        ordinal: 2,
        occurredAt: '2026-08-26T12:04:04.000Z',
      }),
      lifecycle({
        index: 2,
        state: 'running',
        stage: 'verify',
        ordinal: 8,
        occurredAt: '2026-08-26T12:15:34.000Z',
      }),
      lifecycle({
        index: 3,
        state: 'verified',
        stage: 'cleanup',
        ordinal: 9,
        occurredAt: '2026-08-26T12:16:23.000Z',
      }),
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      state: 'verified',
      stage: 'cleanup',
      ordinal: 9,
      plannedStages: 9,
      terminal: true,
      events: 3,
      startedAt: '2026-08-26T12:04:04.000Z',
      lastEventAt: '2026-08-26T12:16:23.000Z',
      lastCursor: cursor(3),
    });
  });

  /*
   * A run genuinely in flight has to read as in flight, or the command would
   * answer "finished" to everything and be useless for the question asked.
   */
  test('leaves a run that has not reached a terminal state open', () => {
    const runs = foldNodeReleaseRuns([
      lifecycle({
        index: 1,
        state: 'running',
        stage: 'prepare',
        ordinal: 2,
        occurredAt: '2026-08-26T12:04:04.000Z',
      }),
    ]);
    expect(runs[0]).toMatchObject({ state: 'running', terminal: false, ordinal: 2 });
    const first = runs[0];
    if (!first) throw new Error('one sample makes one run');
    expect(describeNodeReleaseRun(first)).toContain('→ ');
    expect(describeNodeReleaseRun(first)).toContain('(2/9)');
  });

  test('keeps two invocations of one deployment apart', () => {
    const runs = foldNodeReleaseRuns([
      lifecycle({
        index: 1,
        state: 'verified',
        stage: 'cleanup',
        ordinal: 9,
        occurredAt: '2026-08-26T11:00:00.000Z',
      }),
      lifecycle({
        index: 2,
        state: 'running',
        stage: 'prepare',
        ordinal: 2,
        occurredAt: '2026-08-26T12:04:04.000Z',
        invocationId: '11111111-2222-4333-8444-555555555555',
      }),
    ]);
    expect(runs).toHaveLength(2);
    /* Newest first, because that is the one somebody is asking about. */
    expect(runs[0]?.terminal).toBeFalse();
    expect(runs[1]?.terminal).toBeTrue();
  });

  /*
   * A run spans pages, so a fold of one page is not a fold. Walking is done
   * inside the command rather than left to the caller, because a caller that
   * stops after one page gets an answer that looks complete.
   */
  test('walks the lane rather than folding a single page', async () => {
    const pages = [
      okPage(
        [
          lifecycle({
            index: 1,
            state: 'running',
            stage: 'prepare',
            ordinal: 2,
            occurredAt: '2026-08-26T12:04:04.000Z',
          }),
        ],
        cursor(1),
      ),
      okPage(
        [
          lifecycle({
            index: 2,
            state: 'verified',
            stage: 'cleanup',
            ordinal: 9,
            occurredAt: '2026-08-26T12:16:23.000Z',
          }),
        ],
        cursor(2),
      ),
      okPage([], cursor(2)),
    ];
    let page = 0;
    const written: string[] = [];
    await runNodeReleaseRunsRead({
      args: [],
      exporter: {
        reconcile: async () => undefined,
        read: async () => {
          const next = pages[Math.min(page++, pages.length - 1)];
          if (!next) throw new Error('the walk asked for a page that was not staged');
          return next;
        },
      },
      write: (value) => written.push(value),
    });
    const result: { runs: Array<{ terminal: boolean }>; events: number } = JSON.parse(
      written[0] ?? '{}',
    );
    expect(result.events).toBe(2);
    expect(result.runs[0]?.terminal).toBeTrue();
  });

  /*
   * A lane that refuses to continue must not be folded as though it had. Half a
   * journal presented as the journal is how a reader concludes a run never
   * finished when the record of its finishing was simply unread.
   */
  test('names a walk that stopped early instead of answering anyway', async () => {
    const written: string[] = [];
    await runNodeReleaseRunsRead({
      args: ['--format', 'human'],
      exporter: {
        reconcile: async () => undefined,
        read: async () => ({
          schema: 'node-release-observation-page/v1',
          status: 'gap',
          cursor: cursor(1),
          identity: IDENTITY,
          reason: 'source-record-missing',
          firstAvailableOwnerCursor: null,
        }),
      },
      write: (value) => written.push(value),
    });
    expect(written[0]).toContain('the walk stopped early');
    expect(written[0]).toContain('gap');
  });

  test('includes bounded live control facts without writing heartbeat events', async () => {
    const written: string[] = [];
    await runNodeReleaseRunsRead({
      args: [],
      exporter: {
        reconcile: async () => undefined,
        read: async () => okPage([], cursor(1)),
        readControlStatuses: async () => [
          {
            identity: IDENTITY,
            membership: 'catalog',
            control: {
              status: 'running',
              observedAt: '2026-08-26T12:10:04.000Z',
              lastProgressAt: '2026-08-26T12:04:04.000Z',
              silentForMs: 360_000,
              expectedSilenceMs: 1_200_000,
              control: {
                schemaVersion: 1,
                attemptId: ATTEMPT,
                sha: SHA,
                command: 'auto',
                stage: 'prepare',
                pid: 42,
                transportRunId: null,
                invocationId: INVOCATION,
                startedAt: '2026-08-26T12:04:00.000Z',
                updatedAt: '2026-08-26T12:04:04.000Z',
              },
            },
          },
        ],
      },
      write: (value) => written.push(value),
    });
    const result = JSON.parse(written[0] ?? '{}');
    expect(result.schema).toBe('node-release-runs/v2');
    expect(result.events).toBe(0);
    expect(result.controls).toMatchObject([
      {
        identity: IDENTITY,
        membership: 'catalog',
        control: {
          status: 'running',
          silentForMs: 360_000,
          expectedSilenceMs: 1_200_000,
        },
      },
    ]);
  });
});
