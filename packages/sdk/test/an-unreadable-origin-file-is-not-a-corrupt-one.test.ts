import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readReleaseOrigin } from '../src/release-origin-read.ts';
import {
  originReleaseManifestPath,
  originRevocationPath,
  originStableManifestPath,
} from '../src/release-origin-storage.ts';
import { identity, publish } from './fixtures/release-origin-replica.ts';

/*
 * A file of the origin that is there and damaged is a verdict on its bytes (`corrupt-manifest`);
 * one the operating system refuses to read — here a link where a file belongs, which the
 * bounded reader opens without following — is no verdict at all (`unreadable`, naming the object
 * and the reason). Reading both as `corrupt-manifest` sends an operator to repair a file that
 * was never seen, and loses the reason a permission or I/O fault needs.
 */

async function origin() {
  const value = await identity();
  const originRoot = path.join(value.root, 'origin');
  await publish({
    ...value,
    originRoot,
    version: '1.0.0',
    changedAt: '2026-08-01T00:00:00.000Z',
  });
  return { ...value, originRoot };
}

const read = (value: { originRoot: string; publicKeyPem: string }, version?: string) =>
  readReleaseOrigin({
    originRoot: value.originRoot,
    publicKeyPem: value.publicKeyPem,
    now: new Date('2026-08-02T00:00:00.000Z'),
    ...(version ? { version } : {}),
  });

/** A link where a file belongs: the bounded reader refuses to follow it, with an errno. */
const unreadable = (file: string) => rm(file).then(() => symlink('/etc/hostname', file));

describe('an origin file that cannot be read is unreadable, not corrupt', () => {
  test('a genuine origin reads as ok, and a root with no head reads as not-found', async () => {
    const value = await origin();
    expect(await read(value)).toMatchObject({ status: 'ok' });
    const empty = path.join(value.root, 'nothing');
    expect(await read({ originRoot: empty, publicKeyPem: value.publicKeyPem })).toEqual({
      status: 'not-found',
      version: null,
    });
  });

  test('the channel head: a link is unreadable, damaged bytes are corrupt', async () => {
    const value = await origin();
    const head = originStableManifestPath(value.originRoot);
    await unreadable(head);
    expect(await read(value)).toMatchObject({
      status: 'unreadable',
      version: null,
      object: 'channel-head',
      reason: expect.stringContaining('ELOOP'),
    });
    for (const damage of ['{not json', '']) {
      await rm(head);
      await writeFile(head, damage);
      expect(await read(value)).toEqual({ status: 'corrupt-manifest', version: null });
    }
    await rm(head);
    await mkdir(head);
    expect(await read(value)).toEqual({ status: 'corrupt-manifest', version: null });
  });

  test('a channel revision it must walk: a link is unreadable and names the revision', async () => {
    const value = await origin();
    await unreadable(
      path.join(value.originRoot, 'channels/stable/revisions/000000000001.json'),
    );
    expect(await read(value)).toMatchObject({
      status: 'unreadable',
      version: '1.0.0',
      object: 'channel-revision 1',
    });
  });

  test('the release manifest the head names: a link is unreadable, an absent one is a partial publication', async () => {
    const value = await origin();
    const manifest = originReleaseManifestPath(value.originRoot, '1.0.0');
    await unreadable(manifest);
    expect(await read(value)).toMatchObject({
      status: 'unreadable',
      version: '1.0.0',
      object: 'release-manifest',
    });
    expect(await read(value, '1.0.0')).toMatchObject({
      status: 'unreadable',
      version: '1.0.0',
      object: 'release-manifest',
    });
    await rm(manifest);
    expect(await read(value)).toEqual({
      status: 'partial-publication',
      version: '1.0.0',
      object: 'release-manifest',
    });
    expect(await read(value, '1.0.0')).toEqual({ status: 'not-found', version: '1.0.0' });
  });

  test('a revocation record: a link is unreadable, and no record at all is not a revocation', async () => {
    const value = await origin();
    const revocation = originRevocationPath(value.originRoot, '1.0.0');
    expect(await read(value, '1.0.0')).toMatchObject({ status: 'ok' });
    await mkdir(path.dirname(revocation), { recursive: true });
    await writeFile(revocation, '{}');
    await unreadable(revocation);
    expect(await read(value, '1.0.0')).toMatchObject({
      status: 'unreadable',
      version: '1.0.0',
      object: 'revocation',
    });
    await rm(revocation);
    await writeFile(revocation, '{not json');
    expect(await read(value, '1.0.0')).toEqual({
      status: 'corrupt-manifest',
      version: '1.0.0',
    });
  });
});
