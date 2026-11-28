import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createApplication,
  type DirectoryInbox,
  defineManagedResource,
} from 'stitchkit/application';
import { createDirectoryInbox } from 'stitchkit/application/directory-inbox';
import { createFileStateStore } from 'stitchkit/server';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  type ReleaseTransition,
  ReleaseTransitionSchema,
} from '../src/release-transition.ts';
import type { ReleaseCardTelegramMessage } from '../src/release-transition-card/contract.ts';
import { formatReleaseCardTelegramHtml } from '../src/release-transition-card/format.ts';
import {
  type ReleaseCardJournalConfig,
  type ReleaseCardJournalState,
  ReleaseCardJournalStateSchema,
  type ReleaseCardJournalStore,
} from '../src/release-transition-journal/contract.ts';
import { createReleaseCardJournal } from '../src/release-transition-journal/journal.ts';
import {
  cardPresentation,
  failedTransition,
  releaseTransition,
} from './fixtures/release-card.ts';

const tempRoot = temporaryRoots();
const scope = {
  projectId: 'example',
  deploymentId: 'primary',
  environment: 'production',
};

/** The journal asks for a shape, so a store of a dozen lines is a store. */
function memoryStore(): ReleaseCardJournalStore & { writes: number } {
  let state: ReleaseCardJournalState | null = null;
  const store: ReleaseCardJournalStore & { writes: number } = {
    writes: 0,
    async read() {
      return state;
    },
    async update(transition) {
      const next = await transition(state);
      if (next.state !== state) store.writes += 1;
      state = ReleaseCardJournalStateSchema.parse(JSON.parse(JSON.stringify(next.state)));
      return next.result;
    },
  };
  return store;
}

function journal(overrides: Partial<ReleaseCardJournalConfig> = {}) {
  const store = memoryStore();
  return {
    store,
    journal: createReleaseCardJournal({
      store,
      scope,
      presentation: cardPresentation,
      ...overrides,
    }),
  };
}

describe('the journal of release cards', () => {
  test('one invocation/outcome has one key and one card, whoever asks and however often', async () => {
    const first = journal();
    expect(await first.journal.state()).toBeNull();
    const accepted = await first.journal.accept(releaseTransition());
    expect(accepted.replayed).toBeFalse();
    expect(accepted.key).toMatch(/^release:[0-9a-f]{64}$/);
    expect(accepted.card.kind).toBe('released');
    const again = await first.journal.accept(releaseTransition());
    expect(again).toEqual({ ...accepted, replayed: true });
    expect(first.store.writes).toBe(1);
    // A journal built again over the same store is the same journal.
    const restarted = createReleaseCardJournal({
      store: first.store,
      scope,
      presentation: cardPresentation,
    });
    expect(await restarted.accept(releaseTransition())).toEqual(again);
    // Another outcome of the same invocation, and another deployment, are other cards.
    const failed = await first.journal.accept(failedTransition());
    expect(failed.key).not.toBe(accepted.key);
    const elsewhere = journal({ scope: { ...scope, deploymentId: 'secondary' } });
    expect((await elsewhere.journal.accept(releaseTransition())).key).not.toBe(
      accepted.key,
    );
  });

  test('a failure opens the incident, a later verified run of another invocation closes it, and the recovery card stays one', async () => {
    const { journal: cards } = journal();
    const failure = await cards.accept(
      failedTransition({ invocationId: 'failed', at: '2026-11-13T05:00:00.000Z' }),
    );
    expect(failure.card.kind).toBe('failed');
    expect((await cards.state())?.incident).toEqual({
      invocationId: 'failed',
      at: '2026-11-13T05:00:00.000Z',
    });
    const recovery = releaseTransition({ invocationId: 'fixed' });
    const recovered = await cards.accept(recovery);
    expect(recovered.card.kind).toBe('recovered');
    expect((await cards.state())?.incident).toBeNull();
    // The incident is gone; a redelivery still gets the card that was chosen.
    const replay = await cards.accept(recovery);
    expect(replay.replayed).toBeTrue();
    expect(replay.card.title).toBe('Release incident resolved');
    const next = await cards.accept(
      releaseTransition({ invocationId: 'next', at: '2026-11-13T07:00:00.000Z' }),
    );
    expect(next.card.kind).toBe('released');
  });

  test('a no-op, an equal timestamp and a late older failure neither close nor reopen an incident', async () => {
    const { journal: cards } = journal();
    const at = '2026-11-13T05:00:00.000Z';
    await cards.accept(failedTransition({ invocationId: 'failed', at }));
    const noOp = await cards.accept(
      releaseTransition({
        invocationId: 'idle',
        outcome: 'no-op',
        impact: 'nothing-changed',
        components: [],
        stages: [],
        at: '2026-11-13T05:30:00.000Z',
      }),
    );
    expect(noOp.card.worthAnnouncing).toBeFalse();
    expect((await cards.state())?.latestAt).toBe(at);
    // An equal timestamp proves no order: the incident stays, the card is an ordinary release.
    const same = await cards.accept(releaseTransition({ invocationId: 'same', at }));
    expect(same.card.kind).toBe('released');
    expect((await cards.state())?.incident?.invocationId).toBe('failed');
    await cards.accept(releaseTransition({ invocationId: 'fixed' }));
    expect((await cards.state())?.incident).toBeNull();
    // A failure older than what already counted arrives late and reopens nothing.
    const late = await cards.accept(
      failedTransition({ invocationId: 'older', at: '2026-11-13T04:00:00.000Z' }),
    );
    expect(late.card.kind).toBe('failed');
    expect((await cards.state())?.incident).toBeNull();
    expect((await cards.state())?.latestAt).toBe('2026-11-13T06:00:00.000Z');
  });

  test('other facts under the same invocation/outcome and another deployment over the same store are refused', async () => {
    const { journal: cards, store } = journal();
    await cards.accept(releaseTransition());
    await expect(
      cards.accept(releaseTransition({ product: { before: '1.0.0', after: '9.9.9' } })),
    ).rejects.toThrow('release-card-journal-conflict');
    const foreign = createReleaseCardJournal({
      store,
      scope: { ...scope, environment: 'staging' },
      presentation: cardPresentation,
    });
    await expect(foreign.accept(releaseTransition())).rejects.toThrow(
      'release-card-journal-scope-conflict',
    );
    await expect(foreign.state()).rejects.toThrow('release-card-journal-scope-conflict');
    expect((await cards.state())?.entries).toHaveLength(1);
    expect(() =>
      createReleaseCardJournal({
        store,
        scope,
        presentation: { ...cardPresentation, timeZone: 'Mars/Olympus' },
      }),
    ).toThrow();
    await expect(
      cards.accept({ ...releaseTransition(), invocationId: '' }),
    ).rejects.toThrow();
  });

  test('the journal keeps the newest cards within its window', async () => {
    const { journal: cards } = journal({ retain: 2 });
    for (const [index, invocationId] of ['one', 'two', 'three'].entries())
      await cards.accept(
        releaseTransition({ invocationId, at: `2026-11-13T06:0${index}:00.000Z` }),
      );
    const entries = (await cards.state())?.entries ?? [];
    expect(entries.map((entry) => entry.card.transition.invocationId)).toEqual([
      'two',
      'three',
    ]);
  });
});

/**
 * The whole path an application wires: a transition file dropped into a directory, its own
 * inbox, its own atomic file store, its own sender. The package supplies the schema of the
 * file, the journal and the formatter, and none of the delivery.
 */
describe('an application delivers release cards with its own inbox and store', () => {
  async function application(
    send: (message: ReleaseCardTelegramMessage, key: string) => void,
  ) {
    const directory = await tempRoot('release-cards-');
    const file = path.join(directory, '.release-card-journal.json');
    let now = Date.parse('2026-11-13T06:00:10.000Z');
    const errors: unknown[] = [];
    const cards = createReleaseCardJournal({
      store: createFileStateStore(file, { schema: ReleaseCardJournalStateSchema }),
      scope,
      presentation: cardPresentation,
    });
    const inbox = createDirectoryInbox({
      id: 'release-transitions',
      directory,
      schema: ReleaseTransitionSchema,
      clock: () => new Date(now),
      handle: async ({ entry }) => {
        const { key, card } = await cards.accept(entry);
        if (card.worthAnnouncing) send(formatReleaseCardTelegramHtml(card), key);
      },
      onError: (error) => {
        errors.push(error);
      },
    });
    let intake: DirectoryInbox<ReleaseTransition> | undefined;
    const app = createApplication({
      id: 'example-worker',
      resources: [
        defineManagedResource({ id: 'work', start() {} }),
        { ...inbox, required: false },
        defineManagedResource({
          id: 'inspection',
          required: false,
          dependsOn: [inbox],
          start(context) {
            intake = context.use(inbox);
          },
        }),
      ],
    });
    const snapshot = await app.start();
    if (!intake) throw new Error('inbox was not published');
    return {
      app,
      cards,
      directory,
      errors,
      file,
      intake,
      ready: snapshot.ready,
      drop: (name: string, value: unknown) =>
        writeFile(path.join(directory, `${name}.json`), JSON.stringify(value)),
      later: (ms: number) => {
        now += ms;
      },
    };
  }

  test('a send the channel did not take is repeated with the same card and key, and then never again', async () => {
    const sent: { text: string; key: string }[] = [];
    let refusals = 2;
    const world = await application((message, key) => {
      sent.push({ text: message.text, key });
      if (refusals > 0) {
        refusals -= 1;
        throw new Error('the channel timed out');
      }
    });
    try {
      expect(world.ready).toBeTrue();
      await world.drop('failed', failedTransition({ invocationId: 'failed' }));
      for (let attempt = 0; attempt < 6 && refusals > 0; attempt += 1) {
        await world.intake.flush();
        world.later(3_600_000);
      }
      await world.intake.flush();
      expect(sent).toHaveLength(3);
      expect(new Set(sent.map((message) => message.key)).size).toBe(1);
      expect(new Set(sent.map((message) => message.text)).size).toBe(1);
      expect(sent[0]?.text).toStartWith('<b>🔴 Release failed</b>');
      expect(world.errors.length).toBeGreaterThanOrEqual(2);
      // Delivered: the inbox holds a receipt and the card is not sent on a later pass.
      world.later(3_600_000);
      await world.intake.flush();
      expect(sent).toHaveLength(3);
      expect((await world.intake.state()).receipts).toHaveLength(1);

      // The next release closes the incident although its first send is refused too.
      refusals = 1;
      await world.drop(
        'fixed',
        releaseTransition({ invocationId: 'fixed', at: '2026-11-13T06:00:05.000Z' }),
      );
      await world.intake.flush();
      world.later(3_600_000);
      await world.intake.flush();
      expect(sent.slice(3).map((message) => message.text.split('\n')[0])).toEqual([
        '<b>🟢 Release incident resolved</b>',
        '<b>🟢 Release incident resolved</b>',
      ]);
      expect((await world.cards.state())?.incident).toBeNull();
    } finally {
      await world.app.shutdown();
    }
  });

  test('a transition of a retired schema is set aside, and silence sends nothing', async () => {
    const sent: string[] = [];
    const world = await application((message) => {
      sent.push(message.text);
    });
    try {
      await world.drop('old', {
        ...releaseTransition(),
        schema: 'release-transition/v3',
      });
      await world.drop(
        'idle',
        releaseTransition({
          invocationId: 'idle',
          outcome: 'no-op',
          impact: 'nothing-changed',
          components: [],
          stages: [],
        }),
      );
      await world.intake.flush();
      const state = await world.intake.state();
      expect(
        state.rejected.some((entry) =>
          entry.detail.includes('release-transition-schema-refused'),
        ),
      ).toBeTrue();
      expect(state.receipts).toHaveLength(1);
      expect(sent).toEqual([]);
      expect((await world.cards.state())?.entries).toHaveLength(1);
    } finally {
      await world.app.shutdown();
    }
  });

  test('a journal file that is not a journal fails the card, not the application', async () => {
    const sent: string[] = [];
    const world = await application((message) => {
      sent.push(message.text);
    });
    try {
      await writeFile(world.file, 'not a journal');
      await world.drop('release', releaseTransition());
      await world.intake.flush();
      expect(sent).toEqual([]);
      expect(world.errors.length).toBeGreaterThan(0);
      expect(world.app.getSnapshot().ready).toBeTrue();
      expect(await Bun.file(world.file).text()).toBe('not a journal');
      expect((await world.intake.state()).receipts).toHaveLength(0);
    } finally {
      await world.app.shutdown();
    }
  });
});
