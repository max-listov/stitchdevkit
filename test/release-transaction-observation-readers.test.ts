import { describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  CanonicalReleaseTransactionReadOutcomeSchema,
  RELEASE_TRANSACTION_STAGES,
  writeFileExactMode,
} from 'stitchdevkit';
import { appendMirrorAttempt } from '../scripts/release-mirror-contract.ts';
import {
  createRedactedTail,
  redactReleaseLog,
} from '../scripts/release-transaction/io.ts';
import {
  loadOrCreateReleaseState,
  transitionReleaseState,
} from '../scripts/release-transaction/journal.ts';
import { createCanonicalReleaseObservationStore } from '../scripts/release-transaction/observation.ts';
import { OWNER_PROFILE_FILE } from '../scripts/release-transaction/owner-profile.ts';
import { runReleaseTransactionObservationCli } from '../scripts/release-transaction-observation.ts';
import { transactionFixture } from './fixtures/release-transaction-host.ts';
import {
  identity,
  terminalFixture,
  uid,
} from './fixtures/release-transaction-journal.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('bounded canonical release transaction observation: outcomes and readers', () => {
  test('replays an identity outcome without requiring state or journal files', async () => {
    const root = await tempRoot('devkit-owner-identity-');
    const journalIdentity = identity(root);
    const state = await loadOrCreateReleaseState(journalIdentity);
    await rm(journalIdentity.root, { recursive: true, force: true });
    await rm(path.join(root, 'observation'), { recursive: true, force: true });
    const outcomeRoot = path.join(journalIdentity.root, 'controller-outcomes');
    await mkdir(outcomeRoot, { recursive: true });
    await writeFileExactMode(
      path.join(outcomeRoot, `${'3'.repeat(64)}.json`),
      `${JSON.stringify(
        {
          schema: 'canonical-release-controller-outcome/v1',
          outcome: 'identity-incomplete',
          occurredAt: '2026-08-23T12:04:00.000Z',
          state,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const store = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
    });
    const result = await store.read({ limit: 10 });
    expect(result).toMatchObject({
      status: 'ok',
      events: [
        {
          eventKind: 'terminal',
          terminalOutcome: 'identity-incomplete',
          occurredAt: '2026-08-23T12:04:00.000Z',
        },
      ],
    });
  });

  test('publishes every mirror attempt as a distinct orthogonal projection', async () => {
    const root = await tempRoot('devkit-owner-mirror-');
    const fixture = await terminalFixture(root, 2);
    const pending = appendMirrorAttempt({
      previous: null,
      status: 'mirror-pending',
      version: fixture.state.version,
      receiptDigest: fixture.value.receiptDigest,
      tagObject: fixture.value.tagObject,
      startedAt: '2026-08-23T12:05:00.000Z',
      finishedAt: '2026-08-23T12:05:01.000Z',
      message: 'mirror failed',
    });
    const mirrorFile = path.join(root, fixture.state.version, 'mirror.json');
    await writeFileExactMode(mirrorFile, `${JSON.stringify(pending, null, 2)}\n`, {
      mode: 0o600,
    });
    const store = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
      mirrorEnabled: true,
    });
    await store.appendState(fixture.state, 'release-verified', 'mirror');
    const mirrored = appendMirrorAttempt({
      previous: pending,
      status: 'mirrored',
      version: fixture.state.version,
      receiptDigest: fixture.value.receiptDigest,
      tagObject: fixture.value.tagObject,
      startedAt: '2026-08-23T12:06:00.000Z',
      finishedAt: '2026-08-23T12:06:01.000Z',
    });
    await writeFileExactMode(mirrorFile, `${JSON.stringify(mirrored, null, 2)}\n`, {
      mode: 0o600,
    });
    await store.appendState(fixture.state, 'release-verified', 'mirror');
    const result = await store.read({ limit: 100 });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    const projections = result.events.filter((event) => event.eventKind === 'mirror');
    expect(projections.map((event) => event.mirror?.status)).toEqual([
      'mirror-failed',
      'mirrored',
    ]);
    expect(projections.map((event) => event.occurredAt)).toEqual([
      '2026-08-23T12:05:01.000Z',
      '2026-08-23T12:06:01.000Z',
    ]);
    expect(new Set(projections.map((event) => event.eventId)).size).toBe(2);
    expect(
      result.events.find(
        (event) => event.eventKind === 'transition' && event.stage === 'release-verified',
      )?.terminalOutcome,
    ).toBe('release-verified');
    await store.reconcile();
    const replay = await store.read({ limit: 100 });
    expect(
      replay.status === 'ok'
        ? replay.events.filter(
            (event) =>
              event.eventKind === 'transition' && event.stage === 'release-verified',
          ).length
        : 0,
    ).toBe(1);
  });

  test('redacts credentials before bounded tail retention and types forged cursors', async () => {
    const secret = 'super-sensitive-value';
    const redacted = createRedactedTail(128);
    redacted.write(
      Buffer.from(
        `${'x'.repeat(70_000)}\nAuthorization: token ${secret}\nauthorization=Bearer ${secret}\nLONG_TOKEN=${'q'.repeat(70_000)}${secret}\n`,
      ),
    );
    const retained = redacted.finish();
    expect(retained).not.toContain(secret);
    expect(
      redactReleaseLog(
        `GH_TOKEN=${secret}\nNPM_TOKEN="first\n${secret}"\n-----BEGIN TEST PRIVATE KEY-----\n${secret}\n`,
      ),
    ).not.toContain(secret);

    const root = await tempRoot('devkit-owner-cursors-');
    const store = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
    });
    expect(await store.read({ after: 'not-a-cursor' })).toEqual({
      status: 'expired-cursor',
    });
    expect(
      await store.readReceipt({
        cursor: 'not-a-cursor',
        digest: '0'.repeat(64),
        invocationId: crypto.randomUUID(),
      }),
    ).toEqual({ status: 'expired' });
    expect(
      await store.readLog({
        cursor: `crt1_${'a'.repeat(43)}`,
        digest: '0'.repeat(64),
        invocationId: crypto.randomUUID(),
        after: 'not-a-cursor',
      }),
    ).toEqual({ status: 'unknown-reference' });
  });

  test('bounds concurrent append/read and exposes no root, version, path or command option', async () => {
    const root = await tempRoot('devkit-owner-concurrent-');
    const journalIdentity = identity(root);
    let state = await loadOrCreateReleaseState(journalIdentity);
    const store = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
    });
    const states = [state];
    for (const stage of RELEASE_TRANSACTION_STAGES.slice(1, 6)) {
      state = await transitionReleaseState(journalIdentity, state, stage);
      states.push(state);
    }
    await rm(path.join(root, 'observation'), { recursive: true, force: true });
    const contender = createCanonicalReleaseObservationStore({
      stateRoot: root,
      expectedUid: uid,
    });
    const [first, second, third] = states;
    if (!first || !second || !third) throw new Error('concurrent states missing');
    await Promise.all([
      store.capture(first),
      contender.capture(second),
      store.capture(third),
      contender.read({ limit: 100, maxBytes: 16_384 }),
    ]);
    await store.reconcile();
    const result = await store.read({ limit: 100, maxBytes: 16_384 });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.events).toHaveLength(states.length);
      expect(result.events.length).toBeLessThanOrEqual(100);
      expect(
        result.events.every(
          (event, index) =>
            index === 0 ||
            event.ownerSequence === (result.events[index - 1]?.ownerSequence ?? 0) + 1,
        ),
      ).toBeTrue();
    }
  });

  /*
   * The reader answers about the one state root the sealed owner profile names. Nothing a
   * caller types can point it elsewhere: each command accepts only its own bounded options,
   * and a flag naming a root, a version, a path or a command is refused by name before the
   * store is touched. The positive control is the same call with an allowed option, which
   * reads the profile's root.
   */
  test('a reader command refuses an option that would name a root, version, path or command', async () => {
    const root = await tempRoot('devkit-owner-cli-');
    const written: string[] = [];
    const profile = (await transactionFixture()).profile;
    const environment = {
      write: (value: string) => written.push(value),
      profile: async () => ({ ...profile, stateRoot: root }),
      ownerUid: uid,
    };
    const commands: Parameters<typeof runReleaseTransactionObservationCli>[0][] = [
      'read',
      'receipt-read',
      'log-read',
    ];
    for (const command of commands) {
      for (const flag of ['--root', '--path', '--version', '--command']) {
        await expect(
          runReleaseTransactionObservationCli(command, [flag, 'x'], environment),
        ).rejects.toThrow(`Unknown canonical release observation option: ${flag}`);
      }
    }
    expect(written).toEqual([]);
    await runReleaseTransactionObservationCli('read', ['--limit', '1'], environment);
    expect(written).toHaveLength(1);
    expect(
      CanonicalReleaseTransactionReadOutcomeSchema.parse(JSON.parse(written[0] ?? '')),
    ).toMatchObject({
      status: 'ok',
    });
  });

  test('the installed owner profile has one path, shared by the sealer and every reader', () => {
    expect(OWNER_PROFILE_FILE).toBe('/etc/stitchdevkit/release-owner.json');
  });
});
