import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import {
  CanonicalReleaseTransactionEventSchema,
  canonicalDigest,
  RELEASE_TRANSACTION_STAGES,
  ReleaseReceiptContentSchema,
  writeFileExactMode,
} from 'stitchdevkit';
import { redactReleaseLog } from '../scripts/release-transaction/io.ts';
import {
  loadOrCreateReleaseState,
  transitionReleaseState,
} from '../scripts/release-transaction/journal.ts';
import { createCanonicalReleaseObservationStore } from '../scripts/release-transaction/observation.ts';
import {
  identity,
  terminalFixture,
  uid,
} from './fixtures/release-transaction-journal.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('bounded canonical release transaction observation', () => {
  test('replays ordered transitions idempotently with one opaque cursor lineage', async () => {
    const root = await tempRoot('devkit-owner-observation-');
    const journalIdentity = identity(root);
    let state = await loadOrCreateReleaseState(journalIdentity);
    state = await transitionReleaseState(journalIdentity, state, 'gates-running');
    state = await transitionReleaseState(journalIdentity, state, 'gates-passed');
    const store = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
    });
    await store.capture(state);
    const first = await store.read({ limit: 2 });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') return;
    expect(first.events.map((event) => event.stage)).toEqual([
      'candidate-sealed',
      'gates-running',
    ]);
    expect(first.events.every((event) => event.cursor.startsWith('crt1_'))).toBeTrue();
    const second = await store.read({ after: first.nextCursor, limit: 10 });
    expect(second).toMatchObject({
      status: 'ok',
      events: [{ stage: 'gates-passed' }],
    });
    await store.reconcile();
    const replay = await store.read({ limit: 100 });
    expect(replay.status === 'ok' ? replay.events.length : 0).toBe(3);

    /*
     * A later page of one walk does not reconcile again.
     *
     * Reconciliation passes over every version directory in the state root,
     * and it ran on every page. Measured against fifty-six of them: forty to
     * fifty seconds a page, so a command paging six hundred events spent five
     * minutes repeating the same pass and never finished. The transition
     * below is captured after the walk began, and the unreconciled page does
     * not see it — which is the point: it sits after the cursor and the next
     * walk reads it.
     */
    const walked = await store.read({ limit: 2, reconcile: true });
    if (walked.status !== 'ok') throw new Error('Expected a first page');
    const later = await transitionReleaseState(journalIdentity, state, 'tagged');
    await mkdir(path.join(root, later.version, 'controller-outcomes'), {
      recursive: true,
    });
    await writeFileExactMode(
      path.join(root, later.version, 'controller-outcomes', `${'3'.repeat(64)}.json`),
      `${JSON.stringify({
        schema: 'canonical-release-controller-outcome/v1',
        outcome: 'failed',
        occurredAt: '2026-08-26T09:30:00.000Z',
        state: later,
      })}\n`,
      { mode: 0o600 },
    );
    const unreconciled = await store.read({
      after: walked.nextCursor,
      limit: 100,
      reconcile: false,
    });
    const reconciled = await store.read({ after: walked.nextCursor, limit: 100 });
    const seen = (outcome: typeof reconciled): number =>
      outcome.status === 'ok' ? outcome.events.length : -1;
    /* One more, and exactly one: the outcome the unreconciled page could not see. */
    expect(seen(reconciled)).toBe(seen(unreconciled) + 1);
  });

  test('inventories existing owner events once for a full historical reconciliation', async () => {
    const root = await tempRoot('devkit-owner-amortized-');
    const journalIdentity = identity(root);
    let state = await loadOrCreateReleaseState(journalIdentity);
    for (const stage of RELEASE_TRANSACTION_STAGES.slice(1, 6)) {
      state = await transitionReleaseState(journalIdentity, state, stage);
    }
    const initial = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
    });
    await initial.reconcile();
    const page = await initial.read({ limit: 100, reconcile: false });
    if (page.status !== 'ok') throw new Error('Expected a populated owner lane');
    expect(page.events).toHaveLength(6);

    let existingEventReads = 0;
    const recovered = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
      observeExistingEventRead: () => {
        existingEventReads += 1;
      },
    });
    await recovered.reconcile();
    expect(existingEventReads).toBe(page.events.length);
    const replay = await recovered.read({ limit: 100, reconcile: false });
    expect(replay).toEqual(page);
  });

  test('reads historical v1 and current v2 receipts through one digest-bound contract', async () => {
    const root = await tempRoot('devkit-owner-receipts-');
    const historical = await terminalFixture(path.join(root, 'historical'), 1);
    const current = await terminalFixture(path.join(root, 'current'), 2);
    for (const fixture of [historical, current]) {
      const result = await fixture.store.readReceipt({
        cursor: fixture.event.cursor,
        digest: fixture.value.receiptDigest,
        invocationId: fixture.state.invocationId,
      });
      expect(result.status).toBe('ok');
      if (result.status === 'ok') {
        expect(result.receipt.schemaVersion).toBe(fixture.value.schemaVersion);
        expect(canonicalDigest(ReleaseReceiptContentSchema.parse(result.receipt))).toBe(
          fixture.value.receiptDigest,
        );
      }
      expect(
        await fixture.store.readReceipt({
          cursor: fixture.event.cursor,
          digest: '9'.repeat(64),
          invocationId: fixture.state.invocationId,
        }),
      ).toEqual({ status: 'unknown-reference' });
    }
  });

  test('pages exact redacted log bytes and refuses forged references and symlinks', async () => {
    const root = await tempRoot('devkit-owner-logs-');
    const fixture = await terminalFixture(root, 2);
    const digest = fixture.event.logReferences[0]?.digest;
    if (!digest) throw new Error('fixture log reference missing');
    const first = await fixture.store.readLog({
      cursor: fixture.event.cursor,
      digest,
      invocationId: fixture.state.invocationId,
      maxLines: 1,
      maxBytes: 100,
    });
    expect(first).toMatchObject({ status: 'ok', bytes: 'first line\n', lines: 1 });
    if (first.status !== 'ok') return;
    const second = await fixture.store.readLog({
      cursor: fixture.event.cursor,
      digest,
      invocationId: fixture.state.invocationId,
      after: first.next,
      maxLines: 2,
      maxBytes: 100,
    });
    expect(second).toMatchObject({
      status: 'ok',
      bytes: 'second line\nthird line\n',
      next: null,
    });
    expect(
      await fixture.store.readLog({
        cursor: fixture.event.cursor,
        digest,
        invocationId: crypto.randomUUID(),
      }),
    ).toEqual({ status: 'unknown-reference' });
    const logPath = path.join(root, fixture.state.version, 'logs', '1.log');
    await rm(logPath);
    await symlink('/etc/passwd', logPath);
    expect(
      await fixture.store.readLog({
        cursor: fixture.event.cursor,
        digest,
        invocationId: fixture.state.invocationId,
      }),
    ).toEqual({ status: 'unavailable' });
    expect(
      redactReleaseLog(
        'token=plain postgres://example-user:example-password@host/db\n-----BEGIN TEST PRIVATE KEY-----\nabc\n-----END TEST PRIVATE KEY-----',
      ),
    ).not.toMatch(/plain|:example-password@|\nabc\n/);
  });

  test('types expired cursors, gaps, corrupt records and adversarial bounds', async () => {
    const root = await tempRoot('devkit-owner-outcomes-');
    const journalIdentity = identity(root);
    let state = await loadOrCreateReleaseState(journalIdentity);
    state = await transitionReleaseState(journalIdentity, state, 'gates-running');
    const store = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
    });
    expect(await store.read({ after: `crt1_${'x'.repeat(43)}` })).toEqual({
      status: 'expired-cursor',
    });
    const entries = path.join(root, 'observation', 'entries');
    await rm(journalIdentity.root, { recursive: true, force: true });
    await rm(path.join(entries, '000000000001.json'));
    expect(await store.read({ limit: 10 })).toEqual({
      status: 'gap',
      expectedSequence: 1,
    });
    await rm(entries, { recursive: true, force: true });
    await mkdir(entries, { recursive: true });
    await writeFileExactMode(path.join(entries, '000000000001.json'), '{broken', {
      mode: 0o600,
    });
    expect(await store.read({ limit: 10 })).toMatchObject({
      status: 'corrupt-record',
    });
    await expect(store.read({ limit: 101 })).rejects.toThrow();
    expect(CanonicalReleaseTransactionEventSchema.safeParse({}).success).toBeFalse();
  });

  test('reconciles durable controller outcomes and keeps mirror failure orthogonal', async () => {
    const root = await tempRoot('devkit-owner-terminal-');
    const fixture = await terminalFixture(root, 2);
    await mkdir(path.join(root, fixture.state.version, 'controller-outcomes'), {
      recursive: true,
    });
    await writeFileExactMode(
      path.join(
        root,
        fixture.state.version,
        'controller-outcomes',
        `${'2'.repeat(64)}.json`,
      ),
      `${JSON.stringify(
        {
          schema: 'canonical-release-controller-outcome/v1',
          outcome: 'failed',
          occurredAt: '2026-08-23T12:03:00.000Z',
          state: fixture.state,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    await writeFileExactMode(
      path.join(root, fixture.state.version, 'mirror.json'),
      '{corrupt',
      {
        mode: 0o600,
      },
    );
    const store = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
      mirrorEnabled: true,
    });
    await store.reconcile();
    await store.appendState(fixture.state, 'release-verified', 'mirror');
    const result = await store.read({ limit: 100 });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.events.some((event) => event.terminalOutcome === 'failed')).toBeTrue();
    expect(result.events.at(-1)?.mirror?.status).toBe('mirror-failed');
    expect(result.events.at(-1)?.eventKind).toBe('mirror');
    expect(
      result.events.find((event) => event.terminalOutcome === 'release-verified')
        ?.terminalOutcome,
    ).toBe('release-verified');
  });
});
