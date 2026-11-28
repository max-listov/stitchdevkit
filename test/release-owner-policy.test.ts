import { describe, expect, test } from 'bun:test';
import { chmod, symlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from 'stitchdevkit';
import { ReleaseOwnerProfileSchema } from '../scripts/release-transaction/contract.ts';
import { assertOperatorDirectory } from '../scripts/release-transaction/operator-policy.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

function policy(schemaVersion: number, repositoryRoot = '/home/example-user/devkit') {
  return {
    schemaVersion,
    repositoryRoot,
    originRoot: '/srv/example-origin',
    stateRoot: '/var/lib/example-runtime/transactions',
    publicKeyPath: '/etc/example-runtime/origin-public.pem',
    privateKeyPath: '/etc/example-runtime/origin-private.pem',
    gateUser: 'build-user',
    channel: 'stable',
    producerId: 'example-producer',
    taggerName: 'Release Operator',
    taggerEmail: 'release@example.test',
    candidateSha: 'a'.repeat(40),
    version: '1.2.3',
    sealedAt: '2026-08-30T00:00:00.000Z',
    expiresAt: '2026-08-31T00:00:00.000Z',
    retentionUntil: '2026-09-30T00:00:00.000Z',
    mirror: { enabled: false, remote: 'origin' },
  };
}

describe('release owner installation policy', () => {
  test('refuses a v1 profile by name with the edit that makes it readable', () => {
    const refused = ReleaseOwnerProfileSchema.safeParse(policy(1));
    expect(refused.success).toBe(false);
    const message = refused.error?.issues.map((issue) => issue.message).join('\n');
    expect(message).toContain('release-owner-profile-migration-required');
    expect(message).toContain('set "schemaVersion" to 2');
    expect(ReleaseOwnerProfileSchema.safeParse(policy(3)).success).toBe(false);
  });

  test('accepts an independent v2 installation', () => {
    expect(ReleaseOwnerProfileSchema.parse(policy(2))).toMatchObject({
      repositoryRoot: '/home/example-user/devkit',
      gateUser: 'build-user',
    });
    expect(
      ReleaseOwnerProfileSchema.parse({
        ...policy(2, '/opt/second-devkit'),
        originRoot: '/srv/second-origin',
        stateRoot: '/var/lib/second-runtime/transactions',
        publicKeyPath: '/etc/second-runtime/origin-public.pem',
        privateKeyPath: '/etc/second-runtime/origin-private.pem',
        gateUser: 'second-builder',
        producerId: 'second-producer',
      }),
    ).toMatchObject({
      repositoryRoot: '/opt/second-devkit',
      gateUser: 'second-builder',
      producerId: 'second-producer',
    });
  });

  test('refuses traversal, privileged accounts and mutable authority inside the checkout', () => {
    expect(() =>
      ReleaseOwnerProfileSchema.parse(policy(2, '/home/example-user/../other')),
    ).toThrow();
    expect(() =>
      ReleaseOwnerProfileSchema.parse({ ...policy(2), gateUser: 'root' }),
    ).toThrow();
    expect(() =>
      ReleaseOwnerProfileSchema.parse({
        ...policy(2),
        originRoot: '/home/example-user/devkit/origin',
      }),
    ).toThrow();
  });

  test('refuses symlinked and group-writable operator roots', async () => {
    const root = await tempRoot('release-policy-');
    const owned = path.join(root, 'owned');
    const linked = path.join(root, 'linked');
    await mkdirExactMode(owned, { mode: 0o755, recursive: false });
    await symlink(owned, linked);
    const uid = process.getuid?.() ?? 0;
    await expect(
      assertOperatorDirectory({ target: linked, expectedUid: uid, label: 'fixture' }),
    ).rejects.toThrow('canonical-path');
    await chmod(owned, 0o775);
    await expect(
      assertOperatorDirectory({ target: owned, expectedUid: uid, label: 'fixture' }),
    ).rejects.toThrow('ownership');
  });
});
