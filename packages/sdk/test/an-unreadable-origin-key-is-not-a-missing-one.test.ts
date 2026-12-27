import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  consumerOriginProfilePath,
  readConsumerOriginProfile,
} from '../src/consumer-update/origin-profile.ts';
import { writeConsumerOriginProfile } from '../src/consumer-update/origin-profile-write.ts';

const tempRoot = temporaryRoots();

/*
 * The trusted key a machine's origin profile names can be missing (the operator never put it
 * there) or unreadable (it is there and the operating system refuses it). Both leave the
 * machine unbound, and both are `corrupt` for the reader, but the line an operator reads
 * must say which one it is, and the second keeps its cause.
 */
async function machine(publicKeyPath: string) {
  const targetRoot = await tempRoot('devkit-origin-key-');
  const profilePath = consumerOriginProfilePath({ platform: 'linux', targetRoot });
  await mkdir(path.dirname(profilePath), { recursive: true });
  await writeFile(
    profilePath,
    JSON.stringify({
      schema: 'consumer-origin-profile/v1',
      originRoot: '/srv/origin',
      publicKeyPath,
    }),
  );
  return { targetRoot, profilePath };
}

describe('a trusted key the profile names', () => {
  test('a key that is not there is missing, and has no cause to report', async () => {
    // The absent file sits in a directory the run owns: a path under a system directory
    // answers EACCES for an unprivileged user, which is the unreadable case, not this one.
    const absent = path.join(await tempRoot('devkit-origin-key-absent-'), 'public.pem');
    const { targetRoot, profilePath } = await machine(absent);
    const outcome = await readConsumerOriginProfile({ platform: 'linux', targetRoot });
    expect(outcome).toEqual({
      status: 'corrupt',
      profilePath,
      detail: `trusted public key is missing: ${absent}`,
    });
  });

  test('a key the operating system refuses is unreadable, with its cause', async () => {
    const directory = await tempRoot('devkit-origin-key-dir-');
    const { targetRoot } = await machine(directory);
    const outcome = await readConsumerOriginProfile({ platform: 'linux', targetRoot });
    expect(outcome).toMatchObject({
      status: 'corrupt',
      detail: `trusted public key is unreadable: ${directory}`,
      cause: { code: 'EISDIR' },
    });
  });

  test('binding a machine to a key it cannot read is refused, naming which kind of failure', async () => {
    const targetRoot = await tempRoot('devkit-origin-bind-');
    const directory = await tempRoot('devkit-origin-bind-key-');
    const bind = (publicKeyPath: string) =>
      writeConsumerOriginProfile({
        originRoot: '/srv/origin',
        publicKeyPath,
        platform: 'linux',
        targetRoot,
      });
    await expect(bind(path.join(directory, 'absent.pem'))).rejects.toThrow(
      'Trusted public key is missing',
    );
    const refusal = await bind(directory).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).toMatchObject({
      message: expect.stringContaining('Trusted public key is unreadable'),
      cause: { code: 'EISDIR' },
    });
  });
});
