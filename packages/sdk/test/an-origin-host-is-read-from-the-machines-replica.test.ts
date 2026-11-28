import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { consumerUpdateApplyHint } from '../src/consumer-update/apply-hint.ts';
import { readOriginHostLabel } from '../src/consumer-update/origin-host.ts';
import { consumerOriginProfilePath } from '../src/consumer-update/origin-profile.ts';

const tempRoot = temporaryRoots();

/*
 * The host a machine takes its releases from is what its own replica receipt labels as the
 * source; with no profile, no receipt or a label that names no host there is nothing to name.
 */
async function machine(
  source: string | null,
): Promise<{ platform: 'linux'; targetRoot: string }> {
  const root = await tempRoot('origin-host-');
  const originRoot = path.join(root, 'origin');
  const keyPath = path.join(root, 'key.pem');
  await mkdir(originRoot, { recursive: true });
  await writeFile(keyPath, 'key');
  const profilePath = consumerOriginProfilePath({ platform: 'linux', targetRoot: root });
  await mkdir(path.dirname(profilePath), { recursive: true });
  await writeFile(
    profilePath,
    JSON.stringify({
      schema: 'consumer-origin-profile/v1',
      originRoot,
      publicKeyPath: keyPath,
    }),
  );
  if (source !== null)
    await writeFile(
      path.join(originRoot, 'replica.json'),
      JSON.stringify({
        schema: 'release-origin-replica/v1',
        keyId: 'a'.repeat(64),
        channel: 'stable',
        revision: 1,
        version: '0.1.0',
        releaseDigest: 'b'.repeat(64),
        changedAt: '2026-10-06T00:00:00.000Z',
        syncedAt: '2026-10-06T00:00:00.000Z',
        highestRevisionSeen: 1,
        source,
      }),
    );
  return { platform: 'linux', targetRoot: root };
}

test('the host before the colon of the replica source is the origin host', async () => {
  expect(await readOriginHostLabel(await machine('ALPHA:/srv/origin'))).toBe('ALPHA');
});

test('a label without a host, a missing receipt and a missing profile name no host', async () => {
  expect(await readOriginHostLabel(await machine('/srv/origin'))).toBeNull();
  expect(await readOriginHostLabel(await machine(null))).toBeNull();
  const bare = await tempRoot('origin-host-none-');
  expect(await readOriginHostLabel({ platform: 'linux', targetRoot: bare })).toBeNull();
});

test('the apply hint names the origin host when the machine has one and the placeholder either way', () => {
  const root = '/srv/consumer';
  const named = consumerUpdateApplyHint({ consumerRoot: root, originHost: 'ALPHA' });
  expect(named).toContain(
    'devkit consumer-update "/srv/consumer" --issuer <wire-node-id>',
  );
  expect(named).toContain('takes its releases from "ALPHA"');
  const unnamed = consumerUpdateApplyHint({ consumerRoot: root, originHost: null });
  expect(unnamed).toContain('--issuer <wire-node-id>');
  expect(unnamed).not.toContain('takes its releases from');
});
