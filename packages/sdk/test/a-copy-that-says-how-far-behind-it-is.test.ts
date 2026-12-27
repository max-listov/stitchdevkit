import { describe, expect, test } from 'bun:test';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { readReleaseOrigin } from '../src/release-origin-read.ts';
import {
  describeOriginFreshness,
  readOriginFreshness,
  replicateReleaseOrigin,
} from '../src/release-origin-replica.ts';
import {
  originReplicaReceiptPath,
  readOriginReplicaReceipt,
} from '../src/release-origin-replica-receipt.ts';
import { identity, publish } from './fixtures/release-origin-replica.ts';

/**
 * A store that is a copy, and knows it.
 *
 * Measured across a fleet: the publishing machine held fifty-four releases, a
 * second machine held a structurally complete store of two whose channel named
 * a version twenty-eight minors old, and a third held nothing. The middle one
 * verified — same key, honest signature, complete chain — so from the outside
 * it was a working origin, and binding a consumer to it would have made a
 * year-old version the authority, correctly.
 *
 * Nothing here trusts the carrier. What decides is the key, and what says how
 * far behind a copy is are the two facts already inside the signature: the
 * channel revision and the head's `changedAt`.
 */

describe('a copy that says how far behind it is', () => {
  test('refuses a changed preflight identity before copying a new release', async () => {
    const value = await identity();
    const originRoot = path.join(value.root, 'origin');
    const replicaRoot = path.join(value.root, 'replica');
    await publish({
      ...value,
      originRoot,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    const head = await readReleaseOrigin({
      originRoot,
      publicKeyPem: value.publicKeyPem,
    });
    if (head.status !== 'ok' || !head.channel) throw new Error('Expected a signed head');
    await publish({
      ...value,
      originRoot,
      version: '2.0.0',
      changedAt: '2026-08-02T00:00:00.000Z',
    });
    const outcome = await replicateReleaseOrigin({
      sourceRoot: originRoot,
      targetRoot: replicaRoot,
      publicKeyPem: value.publicKeyPem,
      source: 'frozen preflight',
      expectedStatementDigest: head.channel.statementDigest,
    });
    expect(outcome.status).toBe('refused');
    expect(await Bun.file(path.join(replicaRoot, 'channels/stable.json')).exists()).toBe(
      false,
    );
    expect(await Bun.file(originReplicaReceiptPath(replicaRoot)).exists()).toBe(false);
  });
  test('refuses an oversized frozen release before copying any object or head', async () => {
    const value = await identity();
    const originRoot = path.join(value.root, 'origin');
    const replicaRoot = path.join(value.root, 'replica');
    await publish({
      ...value,
      originRoot,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    await expect(
      replicateReleaseOrigin({
        sourceRoot: originRoot,
        targetRoot: replicaRoot,
        publicKeyPem: value.publicKeyPem,
        source: 'bounded',
        maxBytes: 1,
      }),
    ).rejects.toThrow('byte limit');
    expect(await Bun.file(path.join(replicaRoot, 'channels/stable.json')).exists()).toBe(
      false,
    );
    expect(await Bun.file(originReplicaReceiptPath(replicaRoot)).exists()).toBe(false);
    const cancelled = new AbortController();
    cancelled.abort(new Error('fixture cancellation'));
    await expect(
      replicateReleaseOrigin({
        sourceRoot: originRoot,
        targetRoot: replicaRoot,
        publicKeyPem: value.publicKeyPem,
        source: 'cancelled',
        signal: cancelled.signal,
      }),
    ).rejects.toThrow();
    expect(await Bun.file(path.join(replicaRoot, 'channels/stable.json')).exists()).toBe(
      false,
    );
  });

  test('publishes the verified head when the source advances during copying', async () => {
    const value = await identity();
    const originRoot = path.join(value.root, 'origin');
    const replicaRoot = path.join(value.root, 'replica');
    const headFile = path.join(originRoot, 'channels/stable.json');
    await publish({
      ...value,
      originRoot,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    const firstHead = readFileSync(headFile, 'utf8');
    await publish({
      ...value,
      originRoot,
      version: '1.1.0',
      changedAt: '2026-08-02T00:00:00.000Z',
    });
    const nextHead = readFileSync(headFile, 'utf8');
    const nextRevision = path.join(
      originRoot,
      'channels/stable/revisions/000000000002.json',
    );
    const pendingRevision = path.join(value.root, 'pending-revision.json');
    renameSync(nextRevision, pendingRevision);
    writeFileSync(headFile, firstHead);
    // Source attribution is evaluated after verification, immediately before copying.
    // Advancing the real mutable file here gives a deterministic concurrent publisher.
    const outcome = await replicateReleaseOrigin({
      sourceRoot: originRoot,
      targetRoot: replicaRoot,
      publicKeyPem: value.publicKeyPem,
      get source() {
        renameSync(pendingRevision, nextRevision);
        writeFileSync(headFile, nextHead);
        return 'moving source';
      },
    });
    expect(outcome).toMatchObject({
      status: 'replicated',
      receipt: { version: '1.0.0', revision: 1 },
    });
    const verified = await readReleaseOrigin({
      originRoot: replicaRoot,
      publicKeyPem: value.publicKeyPem,
    });
    expect(verified).toMatchObject({
      status: 'ok',
      channel: { version: '1.0.0', revision: 1 },
    });
    const next = await replicateReleaseOrigin({
      sourceRoot: originRoot,
      targetRoot: replicaRoot,
      publicKeyPem: value.publicKeyPem,
      source: 'next update',
    });
    expect(next).toMatchObject({
      status: 'replicated',
      receipt: { version: '1.1.0', revision: 2 },
    });
  });

  test('serializes concurrent replica writers and retains the highest durable revision', async () => {
    const value = await identity();
    const originRoot = path.join(value.root, 'origin');
    const oldRoot = path.join(value.root, 'old');
    const replicaRoot = path.join(value.root, 'replica');
    await publish({
      ...value,
      originRoot,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    await replicateReleaseOrigin({
      sourceRoot: originRoot,
      targetRoot: oldRoot,
      publicKeyPem: value.publicKeyPem,
      source: 'frozen old head',
    });
    await publish({
      ...value,
      originRoot,
      version: '1.1.0',
      changedAt: '2026-08-02T00:00:00.000Z',
    });
    const outcomes = await Promise.all([
      replicateReleaseOrigin({
        sourceRoot: originRoot,
        targetRoot: replicaRoot,
        publicKeyPem: value.publicKeyPem,
        source: 'new',
      }),
      replicateReleaseOrigin({
        sourceRoot: oldRoot,
        targetRoot: replicaRoot,
        publicKeyPem: value.publicKeyPem,
        source: 'old',
      }),
    ]);
    expect(
      outcomes.every((result) => ['replicated', 'refused'].includes(result.status)),
    ).toBe(true);
    expect(await readOriginReplicaReceipt(replicaRoot)).toMatchObject({
      status: 'ok',
      receipt: { version: '1.1.0', revision: 2, highestRevisionSeen: 2 },
    });
    expect(
      await readReleaseOrigin({
        originRoot: replicaRoot,
        publicKeyPem: value.publicKeyPem,
      }),
    ).toMatchObject({ status: 'ok', channel: { version: '1.1.0', revision: 2 } });
  });

  test('replicating a verified source produces a receipt naming the revision it holds', async () => {
    const { root, privateKeyPem, publicKeyPem } = await identity();
    const originRoot = path.join(root, 'origin');
    const replicaRoot = path.join(root, 'replica');
    await publish({
      root,
      originRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });

    const outcome = await replicateReleaseOrigin({
      sourceRoot: originRoot,
      targetRoot: replicaRoot,
      publicKeyPem,
      source: 'test carrier',
      now: new Date('2026-08-26T00:00:00.000Z'),
    });

    expect(outcome.status).toBe('replicated');
    if (outcome.status !== 'replicated') throw new Error('Expected a replication');
    expect(outcome.receipt.revision).toBe(1);
    expect(outcome.receipt.version).toBe('1.0.0');
    expect(outcome.receipt.syncedAt).toBe('2026-08-26T00:00:00.000Z');
    expect(outcome.receipt.source).toBe('test carrier');
    /* The copy must be usable as an origin, not merely present on disk. */
    const head = await readReleaseOrigin({ originRoot: replicaRoot, publicKeyPem });
    expect(head.status).toBe('ok');
  });

  test('the replica reads back as a replica, and the source as a source', async () => {
    const { root, privateKeyPem, publicKeyPem } = await identity();
    const originRoot = path.join(root, 'origin');
    const replicaRoot = path.join(root, 'replica');
    await publish({
      root,
      originRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    await replicateReleaseOrigin({
      sourceRoot: originRoot,
      targetRoot: replicaRoot,
      publicKeyPem,
      source: 'test carrier',
      now: new Date('2026-08-26T00:00:00.000Z'),
    });

    const source = await readOriginFreshness({
      originRoot,
      publicKeyPem,
      now: new Date('2026-08-26T00:00:00.000Z'),
    });
    const replica = await readOriginFreshness({
      originRoot: replicaRoot,
      publicKeyPem,
      now: new Date('2026-08-26T00:00:00.000Z'),
    });

    expect(source.status).toBe('readable');
    if (source.status !== 'readable') throw new Error('Expected a readable source');
    expect(source.role).toBe('source');
    expect(source.syncedAt).toBe(null);
    if (replica.status !== 'readable') throw new Error('Expected a readable replica');
    expect(replica.role).toBe('replica');
    expect(replica.syncedAt).toBe('2026-08-26T00:00:00.000Z');
    expect(replica.revision).toBe(1);
  });

  /**
   * The whole point: a copy that stopped being updated names itself before
   * anything is taken from it, rather than after an install has already gone
   * to it.
   */
  test('a head that has not moved for longer than the window is stale', async () => {
    const { root, privateKeyPem, publicKeyPem } = await identity();
    const originRoot = path.join(root, 'origin');
    await publish({
      root,
      originRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2025-08-01T00:00:00.000Z',
    });

    const freshness = await readOriginFreshness({
      originRoot,
      publicKeyPem,
      now: new Date('2026-08-26T00:00:00.000Z'),
    });

    if (freshness.status !== 'readable') throw new Error('Expected a readable store');
    expect(freshness.stale).toBe(true);
    expect(describeOriginFreshness(freshness)).toContain('stale');
    expect(describeOriginFreshness(freshness)).toContain('1.0.0');
  });

  test('a window the caller declares is the window that decides', async () => {
    const { root, privateKeyPem, publicKeyPem } = await identity();
    const originRoot = path.join(root, 'origin');
    await publish({
      root,
      originRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2026-08-20T00:00:00.000Z',
    });

    const relaxed = await readOriginFreshness({
      originRoot,
      publicKeyPem,
      now: new Date('2026-08-26T00:00:00.000Z'),
    });
    const strict = await readOriginFreshness({
      originRoot,
      publicKeyPem,
      now: new Date('2026-08-26T00:00:00.000Z'),
      staleAfterMs: 60_000,
    });

    if (relaxed.status !== 'readable' || strict.status !== 'readable') {
      throw new Error('Expected both reads to be readable');
    }
    expect(relaxed.stale).toBe(false);
    expect(strict.stale).toBe(true);
  });

  /**
   * The measured shape, reproduced: two stores signed by the same key, one at
   * a high revision and one at revision one. Handing the low one to the high
   * root must not walk its channel back a year.
   */
  test('a carrier delivering an older tree cannot walk the channel backwards', async () => {
    const { root, privateKeyPem, publicKeyPem } = await identity();
    const currentRoot = path.join(root, 'current');
    const frozenRoot = path.join(root, 'frozen');
    const machineRoot = path.join(root, 'machine');
    await publish({
      root,
      originRoot: frozenRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2025-08-01T00:00:00.000Z',
    });
    await publish({
      root,
      originRoot: currentRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    await publish({
      root,
      originRoot: currentRoot,
      privateKeyPem,
      publicKeyPem,
      version: '2.0.0',
      changedAt: '2026-08-02T00:00:00.000Z',
    });
    await replicateReleaseOrigin({
      sourceRoot: currentRoot,
      targetRoot: machineRoot,
      publicKeyPem,
      source: 'first carrier',
    });

    const refused = await replicateReleaseOrigin({
      sourceRoot: frozenRoot,
      targetRoot: machineRoot,
      publicKeyPem,
      source: 'a carrier holding an older tree',
    });

    expect(refused.status).toBe('refused');
    if (refused.status !== 'refused') throw new Error('Expected a refusal');
    expect(refused.heldRevision).toBe(2);
    expect(refused.offeredRevision).toBe(1);
    /* And the machine still answers with what it had. */
    const head = await readReleaseOrigin({ originRoot: machineRoot, publicKeyPem });
    if (head.status !== 'ok') throw new Error('Expected the machine to keep its head');
    expect(head.manifest.version).toBe('2.0.0');
  });

  /**
   * A root that is itself a source has no receipt, so the floor has to come
   * from its own signed head as well — otherwise the very store this rule was
   * written for (a real origin at a high revision) could be overwritten by an
   * older tree on its first sync.
   */
  test('a source root defends its own revision even with no receipt', async () => {
    const { root, privateKeyPem, publicKeyPem } = await identity();
    const liveRoot = path.join(root, 'live');
    const frozenRoot = path.join(root, 'frozen');
    await publish({
      root,
      originRoot: liveRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    await publish({
      root,
      originRoot: liveRoot,
      privateKeyPem,
      publicKeyPem,
      version: '2.0.0',
      changedAt: '2026-08-02T00:00:00.000Z',
    });
    await publish({
      root,
      originRoot: frozenRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2025-08-01T00:00:00.000Z',
    });

    const refused = await replicateReleaseOrigin({
      sourceRoot: frozenRoot,
      targetRoot: liveRoot,
      publicKeyPem,
      source: 'an older tree',
    });

    expect(refused.status).toBe('refused');
    expect(await readOriginReplicaReceipt(liveRoot)).toEqual({ status: 'absent' });
  });

  test('replicating the same head twice is recognised instead of repeated', async () => {
    const { root, privateKeyPem, publicKeyPem } = await identity();
    const originRoot = path.join(root, 'origin');
    const replicaRoot = path.join(root, 'replica');
    await publish({
      root,
      originRoot,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    await replicateReleaseOrigin({
      sourceRoot: originRoot,
      targetRoot: replicaRoot,
      publicKeyPem,
      source: 'first',
    });

    const again = await replicateReleaseOrigin({
      sourceRoot: originRoot,
      targetRoot: replicaRoot,
      publicKeyPem,
      source: 'second',
    });

    expect(again.status).toBe('already-current');
  });

  /**
   * Two stores signed by the same key can still be two different histories. A
   * copy that kept whichever bytes were already there would build one channel
   * out of two chains, and the failure would surface later as a corrupt
   * manifest — a message that says nothing about the machine having a store of
   * its own. Removing the old one is a decision on somebody's production host,
   * so it is named and left to a person.
   */
  test('a target holding a different history under the same key is named, not merged', async () => {
    const { root, privateKeyPem, publicKeyPem } = await identity();
    const ours = path.join(root, 'ours');
    const theirs = path.join(root, 'theirs');
    await publish({
      root,
      originRoot: ours,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2026-08-01T00:00:00.000Z',
    });
    await publish({
      root,
      originRoot: ours,
      privateKeyPem,
      publicKeyPem,
      version: '2.0.0',
      changedAt: '2026-08-02T00:00:00.000Z',
    });
    /* Same key, same first version, different moment — so a different chain. */
    await publish({
      root,
      originRoot: theirs,
      privateKeyPem,
      publicKeyPem,
      version: '1.0.0',
      changedAt: '2026-08-03T00:00:00.000Z',
    });

    const outcome = await replicateReleaseOrigin({
      sourceRoot: ours,
      targetRoot: theirs,
      publicKeyPem,
      source: 'a carrier meeting another history',
    });

    expect(outcome.status).toBe('diverged');
    if (outcome.status !== 'diverged') throw new Error('Expected a divergence');
    expect(outcome.file).toContain('000000000001.json');
    expect(outcome.detail).toContain('move the existing store aside');
    /* And the target still answers with its own history, untouched. */
    const head = await readReleaseOrigin({ originRoot: theirs, publicKeyPem });
    if (head.status !== 'ok') throw new Error('Expected the target to keep its head');
    expect(head.manifest.version).toBe('1.0.0');
  });

  test('a source that does not verify never becomes a replica', async () => {
    const { root, publicKeyPem } = await identity();
    const emptyRoot = path.join(root, 'empty');
    const replicaRoot = path.join(root, 'replica');
    await mkdir(emptyRoot, { recursive: true });

    const outcome = await replicateReleaseOrigin({
      sourceRoot: emptyRoot,
      targetRoot: replicaRoot,
      publicKeyPem,
      source: 'nothing at all',
    });

    expect(outcome.status).toBe('source-unusable');
    expect(await Bun.file(originReplicaReceiptPath(replicaRoot)).exists()).toBe(false);
  });

  test('a root with no store is absent rather than unreadable', async () => {
    const { root, publicKeyPem } = await identity();

    const freshness = await readOriginFreshness({
      originRoot: path.join(root, 'nowhere'),
      publicKeyPem,
    });

    expect(freshness.status).toBe('absent');
    expect(describeOriginFreshness(freshness)).toContain('no signed origin store');
  });
});
