import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../src/contract/observation.ts';
import {
  appendObservationEvent,
  readObservationJournal,
} from '../src/node/observation/observation-journal.ts';

const tempRoot = temporaryRoots();

async function journalRoot(): Promise<string> {
  const root = await tempRoot('devkit-event-dedupe-');
  return root;
}

/* Parsed rather than asserted: the literal schemaVersion has to survive. */
const observation: ReleaseObservationIdentity = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'sample-project',
  deploymentId: 'primary',
  environment: 'production',
});

/** One transition, as the lane that is being replaced used to shape it. */
function previousEnvelope() {
  return {
    eventId: `release-lifecycle-${'a'.repeat(64)}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: '2026-08-26T10:35:19.000Z',
    observation,
    invocationId: '10000000-0000-4000-8000-000000000001',
    attemptId: null,
    sha: 'b'.repeat(40),
    payload: { state: 'verified', stage: 'activate' },
  };
}

/** Exact source replay is idempotent; another envelope is another claim. */
describe('an event id retains its complete original evidence', () => {
  test('the second arrival returns the first record rather than refusing', async () => {
    const root = await journalRoot();
    const first = await appendObservationEvent(root, previousEnvelope());

    const again = await appendObservationEvent(root, previousEnvelope());

    expect(again.cursor).toBe(first.cursor);
  });

  test('a different envelope for the same id refuses without replacing history', async () => {
    const root = await journalRoot();
    const first = await appendObservationEvent(root, previousEnvelope());

    await expect(
      appendObservationEvent(root, {
        ...previousEnvelope(),
        occurredAt: '2026-08-26T18:19:55.000Z',
        payload: { state: 'verified', stage: 'activate', lane: 'node' },
      }),
    ).rejects.toThrow('Observation source evidence collision');

    const page = await readObservationJournal({ runtimeRoot: root, limit: 10 });

    expect(page.status).toBe('ok');
    expect(page.status === 'ok' ? page.records : []).toHaveLength(1);
    /* The first record stands: a later description does not rewrite history. */
    expect(page.status === 'ok' ? page.records[0] : null).toEqual(first);
  });

  test('a genuinely different transition is still its own record', async () => {
    const root = await journalRoot();
    await appendObservationEvent(root, previousEnvelope());

    await appendObservationEvent(root, {
      ...previousEnvelope(),
      eventId: `release-lifecycle-${'c'.repeat(64)}`,
    });

    const page = await readObservationJournal({ runtimeRoot: root, limit: 10 });

    expect(page.status === 'ok' ? page.records : []).toHaveLength(2);
  });

  test('an exact catch-up replay is idempotent; changing its timestamps refuses', async () => {
    const root = await journalRoot();
    const lane = Array.from({ length: 42 }, (_, index) => ({
      ...previousEnvelope(),
      eventId: `release-lifecycle-${String(index).padStart(64, '0')}`,
    }));
    for (const event of lane) await appendObservationEvent(root, event);

    const repeated = await Promise.all(
      lane.map((event) => appendObservationEvent(root, event)),
    );
    expect(new Set(repeated.map((event) => event.cursor)).size).toBe(42);

    const replay = await Promise.all(
      lane.map(async (event) =>
        appendObservationEvent(root, {
          ...event,
          occurredAt: '2026-08-26T18:19:55.000Z',
        }).then(
          () => 'accepted',
          (error: unknown) => (error instanceof Error ? error.message : 'refused'),
        ),
      ),
    );

    expect(
      replay.every((outcome) =>
        outcome.startsWith('Observation source evidence collision:'),
      ),
    ).toBe(true);
    const page = await readObservationJournal({ runtimeRoot: root, limit: 100 });
    expect(page.status === 'ok' ? page.records : []).toHaveLength(42);
  });
});
