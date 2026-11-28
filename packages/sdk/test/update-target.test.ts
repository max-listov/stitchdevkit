import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  consumerOriginProfilePath,
  readConsumerOriginProfile,
} from '../src/consumer-update/origin-profile.ts';
import {
  classifyUpdateTarget,
  describeDowngradeRefusal,
  readConsumerSuiteIdentity,
  readInstalledSuite,
  resolveUpdateTarget,
  type UpdateTargetProvenance,
  type UpdateTargetResolution,
} from '../src/consumer-update/update-target.ts';
import { compareSemanticVersions } from '../src/semantic-version.ts';
import { readInstalledSuiteVersion } from './fixtures/installed-suite-version.ts';

const tempRoot = temporaryRoots();

test('controller identity remains readable when the current updater cannot migrate that release', async () => {
  const root = await consumerAt('0.227.5');
  expect(await readInstalledSuite(root)).toEqual({
    status: 'too-old',
    version: '0.227.5',
  });
  expect(await readConsumerSuiteIdentity(root)).toEqual({
    status: 'installed',
    version: '0.227.5',
  });
});

async function scratch(): Promise<string> {
  const root = await tempRoot('devkit-update-target-');
  return root;
}

/** A consumer that already adopted one suite. */
async function consumerAt(version: string): Promise<string> {
  const root = await scratch();
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(
    path.join(root, '.devkit/dependencies.json'),
    `${JSON.stringify({
      schemaVersion: 6,
      release: { version },
      archive: `.devkit/archives/stitchdevkit-${version}.tgz`,
      packageFiles: ['package.json'],
    })}\n`,
  );
  return root;
}

/** A machine bound to one signed origin. */
async function boundMachine(): Promise<string> {
  const root = await scratch();
  const profilePath = consumerOriginProfilePath({
    platform: 'linux',
    targetRoot: root,
  });
  await mkdir(path.dirname(profilePath), { recursive: true });
  await writeFile(path.join(root, 'origin-public.pem'), 'PUBLIC KEY BYTES\n');
  await writeFile(
    profilePath,
    `${JSON.stringify({
      schema: 'consumer-origin-profile/v1',
      originRoot: '/srv/stitchdevkit-origin',
      publicKeyPath: path.join(root, 'origin-public.pem'),
    })}\n`,
  );
  return root;
}

describe('semantic suite ordering', () => {
  test('orders by field, not lexically', () => {
    expect(compareSemanticVersions('0.18.2', '0.17.16')).toBeGreaterThan(0);
    expect(compareSemanticVersions('0.17.16', '0.18.2')).toBeLessThan(0);
    expect(compareSemanticVersions('0.18.2', '0.18.2')).toBe(0);
    /* The case the mirror produced: 9 > 16 lexically, 9 < 16 semantically. */
    expect(compareSemanticVersions('0.17.9', '0.17.16')).toBeLessThan(0);
  });
});

describe('installed suite version', () => {
  test('is read from the consumer receipt', async () => {
    expect(await readInstalledSuiteVersion(await consumerAt('0.234.5'))).toBe('0.234.5');
  });

  test('is absent for a consumer that never adopted a suite', async () => {
    expect(await readInstalledSuiteVersion(await scratch())).toBeNull();
    expect(await readInstalledSuite(await scratch())).toEqual({ status: 'absent' });
  });

  /*
   * A broken installation used to be folded into the same `null` as a fresh one,
   * which switched downgrade protection off for exactly the machine an
   * accidental downgrade hurts most.
   */
  test('tells a broken installation apart from a fresh one', async () => {
    const unparseable = await scratch();
    await mkdir(path.join(unparseable, '.devkit'), { recursive: true });
    await writeFile(path.join(unparseable, '.devkit/dependencies.json'), '{ not json');
    expect(await readInstalledSuite(unparseable)).toMatchObject({ status: 'corrupt' });
  });

  /*
   * A receipt of a layout this release does not read is neither fresh nor corrupt: it is a consumer
   * older than the updater reads, and the update sends it to the minimum release first.
   */
  test('names a receipt of an earlier layout as too old, and reads no version from it', async () => {
    for (const schemaVersion of [4, 5]) {
      const root = await scratch();
      await mkdir(path.join(root, '.devkit'), { recursive: true });
      await writeFile(
        path.join(root, '.devkit/dependencies.json'),
        `${JSON.stringify({ schemaVersion, suiteManifest: 'vendor/x.json', dependencies: {} })}\n`,
      );
      expect(await readInstalledSuite(root)).toEqual({
        status: 'too-old',
        version: null,
      });
      expect(await readInstalledSuiteVersion(root)).toBeNull();
    }
  });

  /*
   * A receipt that cannot be read says nothing about the installed version. Reading it as a fresh
   * consumer would skip the downgrade guard; a directory where the file belongs fails the read for
   * root and non-root alike.
   */
  test('an unreadable receipt is unavailable, never a fresh consumer', async () => {
    const unreadableReceipt = await scratch();
    await mkdir(path.join(unreadableReceipt, '.devkit/dependencies.json'), {
      recursive: true,
    });
    const receipt = await readInstalledSuite(unreadableReceipt);
    expect(receipt).toMatchObject({ status: 'unavailable' });
    if (receipt.status !== 'unavailable') throw new Error('unreachable');
    expect(receipt.cause).toBeInstanceOf(Error);
    expect(receipt.detail).toContain('.devkit/dependencies.json cannot be read');
    /* The version alone stays null for a caller that has already handled the outcome. */
    expect(await readInstalledSuiteVersion(unreadableReceipt)).toBeNull();
  });
});

describe('default origin profile', () => {
  test('is read from the fixed machine path', async () => {
    const root = await boundMachine();

    const outcome = await readConsumerOriginProfile({
      platform: 'linux',
      targetRoot: root,
    });

    expect(outcome.status).toBe('installed');
    if (outcome.status !== 'installed') throw new Error('unreachable');
    expect(outcome.profile.originRoot).toBe('/srv/stitchdevkit-origin');
    expect(outcome.publicKeyPem).toBe('PUBLIC KEY BYTES\n');
  });

  test('reports a missing profile as missing, naming the path it looked at', async () => {
    const root = await scratch();

    const outcome = await readConsumerOriginProfile({
      platform: 'linux',
      targetRoot: root,
    });

    expect(outcome.status).toBe('missing');
    if (outcome.status !== 'missing') throw new Error('unreachable');
    expect(outcome.profilePath).toContain('/etc/stitchdevkit/origin-profile.json');
  });

  /*
   * A profile naming a key nobody can read means the operator bound this
   * machine and the binding is broken. Falling back would undo that intent.
   */
  test('reports an unreadable trusted key as corrupt, not missing', async () => {
    const root = await scratch();
    const profilePath = consumerOriginProfilePath({
      platform: 'linux',
      targetRoot: root,
    });
    await mkdir(path.dirname(profilePath), { recursive: true });
    await writeFile(
      profilePath,
      `${JSON.stringify({
        schema: 'consumer-origin-profile/v1',
        originRoot: '/srv/stitchdevkit-origin',
        publicKeyPath: path.join(root, 'absent.pem'),
      })}\n`,
    );

    const outcome = await readConsumerOriginProfile({
      platform: 'linux',
      targetRoot: root,
    });

    expect(outcome.status).toBe('corrupt');
  });
});

describe('update target resolution', () => {
  const signed = (tag: string) => async () => tag;
  const mirror = (tag: string) => async () => tag;

  test('prefers the machine origin profile over the mirror', async () => {
    const root = await boundMachine();

    const resolution = await resolveUpdateTarget({
      resolveSignedOrigin: signed('v0.18.12'),
      resolveMirror: mirror('v0.17.16'),
      profile: () => readConsumerOriginProfile({ platform: 'linux', targetRoot: root }),
    });

    expect(resolution).toMatchObject({
      tag: 'v0.18.12',
      version: '0.18.12',
      provenance: 'signed-origin',
      defaultOrigin: 'installed',
      originRoot: '/srv/stitchdevkit-origin',
    });
  });

  test('falls to the mirror without a profile and says why', async () => {
    const root = await scratch();

    const resolution = await resolveUpdateTarget({
      resolveSignedOrigin: signed('v0.18.12'),
      resolveMirror: mirror('v0.17.16'),
      profile: () => readConsumerOriginProfile({ platform: 'linux', targetRoot: root }),
    });

    expect(resolution.provenance).toBe('mirror');
    expect(resolution.defaultOrigin).toBe('missing');
    expect(resolution.detail).toContain('no signed origin profile at');
  });

  /*
   * A bound machine never reads somewhere else on its own: an unavailable
   * origin is a failure to report, not a reason to substitute a channel.
   */
  test('does not substitute the mirror when a bound origin is unavailable', async () => {
    const root = await boundMachine();

    await expect(
      resolveUpdateTarget({
        resolveSignedOrigin: async () => {
          throw new Error('Internal release origin refused stable: not-found');
        },
        resolveMirror: mirror('v0.17.16'),
        profile: () => readConsumerOriginProfile({ platform: 'linux', targetRoot: root }),
      }),
    ).rejects.toThrow(/refused stable/);
  });

  test('an exact tag wins and is marked as such', async () => {
    const resolution = await resolveUpdateTarget({
      explicitTag: 'v0.14.0',
      resolveSignedOrigin: signed('v0.18.12'),
      resolveMirror: mirror('v0.17.16'),
      profile: async () => ({ status: 'missing', profilePath: '/absent' }),
    });

    expect(resolution).toMatchObject({
      tag: 'v0.14.0',
      provenance: 'explicit-tag',
      defaultOrigin: 'explicit',
    });
  });

  /*
   * The delegating updater passes the tag its own resolution found in the
   * machine profile, and no origin. That tag is fetched from the same signed
   * origin, not from the mirror.
   */
  test('an exact tag on a bound machine is fetched from its signed origin', async () => {
    const root = await boundMachine();
    const resolution = await resolveUpdateTarget({
      explicitTag: 'v0.14.0',
      resolveSignedOrigin: signed('v0.18.12'),
      resolveMirror: mirror('v0.17.16'),
      profile: () => readConsumerOriginProfile({ platform: 'linux', targetRoot: root }),
    });

    expect(resolution).toMatchObject({
      tag: 'v0.14.0',
      provenance: 'explicit-tag',
      defaultOrigin: 'installed',
    });
    expect(resolution.originRoot).not.toBeNull();
    expect(resolution.publicKeyPem).not.toBeNull();
  });

  test('explicit origin with fallback records that the mirror answered', async () => {
    const resolution = await resolveUpdateTarget({
      explicitOriginRoot: '/srv/origin',
      explicitPublicKeyPem: 'PUBLIC',
      allowMirrorFallback: true,
      resolveSignedOrigin: async () => {
        throw new Error('origin unavailable');
      },
      resolveMirror: mirror('v0.17.16'),
    });

    expect(resolution.provenance).toBe('mirror');
    expect(resolution.detail).toContain('signed origin unavailable');
  });
});

describe('downgrade refusal', () => {
  const resolution = (
    version: string,
    provenance: UpdateTargetProvenance,
  ): UpdateTargetResolution => ({
    tag: `v${version}`,
    version,
    provenance,
    defaultOrigin: provenance === 'explicit-tag' ? 'explicit' : 'missing',
    originRoot: null,
    publicKeyPem: null,
    detail: null,
  });

  /* The reported failure: 0.18.2 installed, stale mirror proposes 0.17.16. */
  test('refuses a stale mirror target older than the installed suite', () => {
    const verdict = classifyUpdateTarget({
      installedVersion: '0.18.2',
      resolution: resolution('0.17.16', 'mirror'),
    });

    expect(verdict).toMatchObject({
      status: 'downgrade-refused',
      installedVersion: '0.18.2',
      targetVersion: '0.17.16',
      provenance: 'mirror',
    });
    if (verdict.status !== 'downgrade-refused') throw new Error('unreachable');
    expect(describeDowngradeRefusal(verdict)).toContain('No signed origin profile');
  });

  test('a version the operator asked for is named apart from what the channel offers', () => {
    const verdict = classifyUpdateTarget({
      installedVersion: '0.241.6',
      resolution: resolution('0.241.4', 'signed-origin'),
    });
    if (verdict.status !== 'downgrade-refused') throw new Error('unreachable');
    expect(
      describeDowngradeRefusal({
        ...verdict,
        requested: true,
        channelVersion: '0.241.7',
      }),
    ).toStartWith(
      'downgrade-refused: installed 0.241.6, you asked for 0.241.4, which is older. The signed stable channel offers 0.241.7.',
    );
    expect(
      describeDowngradeRefusal({ ...verdict, channelVersion: '0.241.4' }),
    ).toStartWith(
      'downgrade-refused: installed 0.241.6, the signed stable channel resolved 0.241.4.',
    );
  });

  test('accepts a newer target', () => {
    expect(
      classifyUpdateTarget({
        installedVersion: '0.18.2',
        resolution: resolution('0.18.12', 'signed-origin'),
      }),
    ).toEqual({ status: 'allowed' });
  });

  test('accepts the same version', () => {
    expect(
      classifyUpdateTarget({
        installedVersion: '0.18.2',
        resolution: resolution('0.18.2', 'signed-origin'),
      }),
    ).toEqual({ status: 'allowed' });
  });

  test('accepts the first adoption, which cannot be a downgrade', () => {
    expect(
      classifyUpdateTarget({
        installedVersion: null,
        resolution: resolution('0.17.16', 'mirror'),
      }),
    ).toEqual({ status: 'allowed' });
  });

  test('allows an exact older tag only with explicit intent', () => {
    expect(
      classifyUpdateTarget({
        installedVersion: '0.18.2',
        resolution: resolution('0.17.16', 'explicit-tag'),
        downgradeIntent: true,
      }),
    ).toEqual({ status: 'allowed' });
  });

  /*
   * Intent names an exact version. A stale marker resolving backwards is never
   * allowed to deployment in for that decision.
   */
  test('does not let intent rescue a resolved stale marker', () => {
    const verdict = classifyUpdateTarget({
      installedVersion: '0.18.2',
      resolution: resolution('0.17.16', 'mirror'),
      downgradeIntent: true,
    });

    expect(verdict.status).toBe('downgrade-refused');
  });
});
