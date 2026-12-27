import { describe, expect, test } from 'bun:test';
import { readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { durableFiles } from '../src/durable-file.ts';
import { revokeReleaseOrigin } from '../src/release-origin-publish.ts';
import { readReleaseOrigin } from '../src/release-origin-read.ts';
import { replicateReleaseOrigin } from '../src/release-origin-replica.ts';
import {
  originReplicaReceiptPath,
  readOriginReplicaReceipt,
} from '../src/release-origin-replica-receipt.ts';
import { originRevocationPath } from '../src/release-origin-storage.ts';
import { identity, publish } from './fixtures/release-origin-replica.ts';

describe('crash-safe replica publication and revocation capture', () => {
  test('a revoked source root retains its signed revision floor without a replica receipt', async () => {
    const value = await identity();
    const originRoot = path.join(value.root, 'origin');
    const oldRoot = path.join(value.root, 'old');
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
      source: 'old snapshot',
    });
    await publish({
      ...value,
      originRoot,
      version: '2.0.0',
      changedAt: '2026-08-02T00:00:00.000Z',
    });
    const head = await readReleaseOrigin({
      originRoot,
      publicKeyPem: value.publicKeyPem,
    });
    if (head.status !== 'ok') throw new Error('Expected current signed authority');
    await revokeReleaseOrigin({
      ...value,
      originRoot,
      version: head.manifest.version,
      releaseDigest: head.manifest.releaseDigest,
      reason: 'fixture newer authority revoked',
      producerId: 'release-owner',
    });
    expect(await readOriginReplicaReceipt(originRoot)).toEqual({ status: 'absent' });
    expect(
      await replicateReleaseOrigin({
        sourceRoot: oldRoot,
        targetRoot: originRoot,
        publicKeyPem: value.publicKeyPem,
        source: 'stale delivery',
      }),
    ).toMatchObject({ status: 'refused', heldRevision: 2, offeredRevision: 1 });
    expect(
      await readReleaseOrigin({ originRoot, publicKeyPem: value.publicKeyPem }),
    ).toMatchObject({ status: 'revoked', version: '2.0.0' });
  });
  for (const interruption of ['failure', 'cancellation'])
    test(`an interrupted revision append keeps the published prefix readable after ${interruption}`, async () => {
      const value = await identity();
      const originRoot = path.join(value.root, 'origin');
      const replicaRoot = path.join(value.root, 'replica');
      await publish({
        ...value,
        originRoot,
        version: '1.0.0',
        changedAt: '2026-08-01T00:00:00.000Z',
      });
      await replicateReleaseOrigin({
        sourceRoot: originRoot,
        targetRoot: replicaRoot,
        publicKeyPem: value.publicKeyPem,
        source: 'first',
      });
      const headFile = path.join(replicaRoot, 'channels/stable.json');
      const firstHead = readFileSync(headFile, 'utf8');
      await publish({
        ...value,
        originRoot,
        version: '2.0.0',
        changedAt: '2026-08-02T00:00:00.000Z',
      });
      const controller = new AbortController();
      const originalReplace = durableFiles.replace;
      durableFiles.replace = async (contents, destination) => {
        if (destination === headFile) {
          if (interruption === 'cancellation')
            controller.abort(new Error('fixture-abort-before-head'));
          throw new Error('fixture-interrupted-before-head');
        }
        return originalReplace(contents, destination);
      };
      try {
        await expect(
          replicateReleaseOrigin({
            sourceRoot: originRoot,
            targetRoot: replicaRoot,
            publicKeyPem: value.publicKeyPem,
            source: interruption,
            signal: controller.signal,
          }),
        ).rejects.toThrow('fixture-interrupted-before-head');
      } finally {
        durableFiles.replace = originalReplace;
      }
      expect(readFileSync(headFile, 'utf8')).toBe(firstHead);
      expect(
        await Bun.file(
          path.join(replicaRoot, 'channels/stable/revisions/000000000002.json'),
        ).exists(),
      ).toBe(true);
      expect(
        await readReleaseOrigin({
          originRoot: replicaRoot,
          publicKeyPem: value.publicKeyPem,
        }),
      ).toMatchObject({ status: 'ok', channel: { version: '1.0.0', revision: 1 } });
      const firstRevision = path.join(
        replicaRoot,
        'channels/stable/revisions/000000000001.json',
      );
      const missingRevision = path.join(value.root, 'missing-revision.json');
      renameSync(firstRevision, missingRevision);
      expect(
        await readReleaseOrigin({
          originRoot: replicaRoot,
          publicKeyPem: value.publicKeyPem,
        }),
      ).toMatchObject({ status: 'corrupt-manifest' });
      renameSync(missingRevision, firstRevision);
      expect(
        await replicateReleaseOrigin({
          sourceRoot: originRoot,
          targetRoot: replicaRoot,
          publicKeyPem: value.publicKeyPem,
          source: 'retry',
        }),
      ).toMatchObject({ status: 'replicated', receipt: { revision: 2 } });
    });

  for (const moment of [
    'after-preflight',
    'during-head-publication',
    'after-final-capture',
  ])
    test(`a signed revocation appearing ${moment} cannot leave a usable replica`, async () => {
      const value = await identity();
      const originRoot = path.join(value.root, 'origin');
      const replicaRoot = path.join(value.root, 'replica');
      await publish({
        ...value,
        originRoot,
        version: '1.0.0',
        changedAt: '2026-08-01T00:00:00.000Z',
      });
      await replicateReleaseOrigin({
        sourceRoot: originRoot,
        targetRoot: replicaRoot,
        publicKeyPem: value.publicKeyPem,
        source: 'first',
      });
      const head = await readReleaseOrigin({
        originRoot,
        publicKeyPem: value.publicKeyPem,
      });
      if (head.status !== 'ok') throw new Error('Expected a verified release');
      await revokeReleaseOrigin({
        ...value,
        originRoot,
        version: '1.0.0',
        releaseDigest: head.manifest.releaseDigest,
        reason: 'fixture revocation',
        producerId: 'release-owner',
      });
      const revokedFile = originRevocationPath(originRoot, '1.0.0');
      const pending = path.join(value.root, 'pending-revocation.json');
      renameSync(revokedFile, pending);
      const originalReplace = durableFiles.replace;
      durableFiles.replace = async (contents, destination) => {
        if (
          (moment === 'during-head-publication' &&
            destination === path.join(replicaRoot, 'channels/stable.json')) ||
          (moment === 'after-final-capture' &&
            destination === originReplicaReceiptPath(replicaRoot))
        )
          renameSync(pending, revokedFile);
        return originalReplace(contents, destination);
      };
      try {
        const outcome = await replicateReleaseOrigin({
          sourceRoot: originRoot,
          targetRoot: replicaRoot,
          publicKeyPem: value.publicKeyPem,
          get source() {
            if (moment === 'after-preflight') renameSync(pending, revokedFile);
            return 'revocation race';
          },
        });
        if (moment === 'after-final-capture') {
          expect(outcome.status).toBe('already-current');
          expect(
            await readReleaseOrigin({
              originRoot: replicaRoot,
              publicKeyPem: value.publicKeyPem,
            }),
          ).toMatchObject({ status: 'ok' });
        } else
          expect(outcome).toMatchObject({
            status: 'source-unusable',
            source: { status: 'revoked' },
          });
      } finally {
        durableFiles.replace = originalReplace;
      }
      if (moment === 'after-final-capture')
        expect(
          await replicateReleaseOrigin({
            sourceRoot: originRoot,
            targetRoot: replicaRoot,
            publicKeyPem: value.publicKeyPem,
            source: 'next delivery',
          }),
        ).toMatchObject({ status: 'source-unusable', source: { status: 'revoked' } });
      expect(
        await readReleaseOrigin({
          originRoot: replicaRoot,
          publicKeyPem: value.publicKeyPem,
        }),
      ).toMatchObject({ status: 'revoked', reason: 'fixture revocation' });
      expect(readFileSync(originRevocationPath(replicaRoot, '1.0.0'), 'utf8')).toBe(
        readFileSync(revokedFile, 'utf8'),
      );
      expect(await readOriginReplicaReceipt(replicaRoot)).toMatchObject({
        status: 'ok',
        receipt: {
          source: moment === 'after-final-capture' ? 'revocation race' : 'first',
        },
      });
    });
});
