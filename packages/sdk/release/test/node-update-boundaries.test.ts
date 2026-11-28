import { expect, test } from 'bun:test';
import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replicateReleaseOrigin } from 'stitchdevkit';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { NodeUpdateCancelled } from '../src/node/update/cancellation.ts';
import {
  NodeUpdateResultSchema,
  NodeUpdateSourceSchema,
} from '../src/node/update/contract.ts';
import { freezeNodeUpdateSource } from '../src/node/update/source.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { configured, nodeUpdateTest, verified } from './fixtures/node-update-node.ts';
import { offerUpdateRelease } from './fixtures/node-update-origin.ts';

test('the technical already-replicated path upgrades a profile without a delivery field', async () => {
  const node = await configured();
  const profileFile = path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json');
  const profile = HostAppsProfileSchema.parse(
    JSON.parse(await readFile(profileFile, 'utf8')),
  );
  delete profile.surfaceUpdateSource;
  await writeFile(profileFile, JSON.stringify(profile));
  await replicateReleaseOrigin({
    sourceRoot: node.originRoot,
    targetRoot: path.join(node.root, 'replica'),
    publicKeyPem: node.publicKeyPem,
    source: 'fixture',
  });
  const result = await runNodeUpdate({
    request: { mode: 'check' },
    sourcePolicy: 'bound-store',
    targetRoot: node.targetRoot,
    verify: verified,
  });
  expect(result.status).toBe('available');
  expect(result.target?.version).toBe('2.0.0');
  const human = await runNodeUpdate({
    request: { mode: 'check' },
    targetRoot: node.targetRoot,
    verify: verified,
  });
  expect(human.status).toBe('incomplete-source');
});

nodeUpdateTest(
  'manual and scheduler admission have only one installation winner',
  async () => {
    const node = await configured();
    let installations = 0;
    const input = {
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: verified,
      apply: async ({ version }: { version: string }) => {
        installations += 1;
        // sleeps: a slow installation, so a second update meets the lock of the first.
        await Bun.sleep(30);
        await mkdir(path.join(node.libraryRoot, version));
        await rm(path.join(node.libraryRoot, 'current'));
        await symlink(
          path.join(node.libraryRoot, version),
          path.join(node.libraryRoot, 'current'),
        );
        return { ok: true, detail: 'fixture install' };
      },
    } satisfies Parameters<typeof runNodeUpdate>[0];
    const outcomes = await Promise.all([
      runNodeUpdate(input),
      runNodeUpdate({ ...input, sourcePolicy: 'bound-store' }),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      'current',
      'updated',
    ]);
    expect(installations).toBe(1);
  },
);

test('local signed selection refuses its byte limit before creating a copy', async () => {
  const node = await configured();
  const destination = path.join(node.root, 'bounded-copy');
  await expect(
    freezeNodeUpdateSource({
      source: { kind: 'local', root: node.originRoot, maxBytes: 1 },
      destination,
      publicKeyPem: node.publicKeyPem,
    }),
  ).rejects.toThrow('node-update-transfer-budget-exceeded');
  expect(await Bun.file(path.join(destination, 'channels/stable.json')).exists()).toBe(
    false,
  );
});

test('invalid channel signature refuses before any selected object transfer', async () => {
  const node = await configured();
  const channel = path.join(node.originRoot, 'channels/stable.json');
  const raw = JSON.parse(await readFile(channel, 'utf8'));
  await writeFile(channel, JSON.stringify({ ...raw, signature: 'tampered' }));
  const destination = path.join(node.root, 'invalid-copy');
  await expect(
    freezeNodeUpdateSource({
      source: { kind: 'local', root: node.originRoot },
      destination,
      publicKeyPem: node.publicKeyPem,
    }),
  ).rejects.toThrow('invalid-signature');
  expect(await Bun.file(path.join(destination, 'channels/stable.json')).exists()).toBe(
    false,
  );
});

test('an older signed source cannot erase the node highest revision even in check', async () => {
  const node = await configured();
  await replicateReleaseOrigin({
    sourceRoot: node.originRoot,
    targetRoot: path.join(node.root, 'older'),
    publicKeyPem: node.publicKeyPem,
    source: 'fixture',
  });
  await offerUpdateRelease({ ...node, version: '3.0.0' });
  await replicateReleaseOrigin({
    sourceRoot: node.originRoot,
    targetRoot: path.join(node.root, 'replica'),
    publicKeyPem: node.publicKeyPem,
    source: 'fixture',
  });
  const profileFile = path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json');
  const profile = HostAppsProfileSchema.parse(
    JSON.parse(await readFile(profileFile, 'utf8')),
  );
  profile.surfaceUpdateSource = { kind: 'local', root: path.join(node.root, 'older') };
  await writeFile(profileFile, JSON.stringify(profile));
  const result = await runNodeUpdate({
    request: { mode: 'check' },
    targetRoot: node.targetRoot,
    verify: verified,
  });
  expect(result.status).toBe('origin-behind');
  expect(result.target?.revision).toBe(1);
});

nodeUpdateTest(
  'typed pre-switch installer cancellation records a terminal cancellation',
  async () => {
    const node = await configured();
    const previous = await readlink(path.join(node.libraryRoot, 'current'));
    const result = await runNodeUpdate({
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: verified,
      apply: async ({ onStage }) => {
        onStage?.('install', 'started');
        throw new NodeUpdateCancelled();
      },
    });
    expect(result.status).toBe('cancelled');
    expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(previous);
    const receipt = NodeUpdateResultSchema.parse(
      JSON.parse(await readFile(path.join(node.stateRoot, 'node-update.json'), 'utf8')),
    );
    expect(receipt.status).toBe('cancelled');
  },
);

test('a verified installed A reports a newer B separately without claiming current', async () => {
  const node = await configured('2.0.0');
  const result = await runNodeUpdate({
    request: { mode: 'check' },
    targetRoot: node.targetRoot,
    verify: async ({ version }) => ({
      ...(await verified({ version })),
      available: { version: '3.0.0', revision: 2, releaseDigest: 'd'.repeat(64) },
    }),
  });
  expect(result.status).toBe('available');
  expect(result.target?.version).toBe('2.0.0');
  expect(result.observedVersion).toBe('2.0.0');
  expect(result.available?.version).toBe('3.0.0');
  expect(result.selfVerification).toBe('verified');
});

test('delivery declarations reject control delimiters and SSH option injection', () => {
  for (const root of ['/tmp/a\0b', '/tmp/a\nb', '/tmp/a\rb'])
    expect(NodeUpdateSourceSchema.safeParse({ kind: 'local', root }).success).toBe(false);
  expect(
    NodeUpdateSourceSchema.safeParse({
      kind: 'ssh',
      host: '-oProxyCommand=unsafe',
      root: '/srv/origin',
    }).success,
  ).toBe(false);
});
