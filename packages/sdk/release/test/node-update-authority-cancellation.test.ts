import { expect, test } from 'bun:test';
import { readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  readReleaseOrigin,
  replicateReleaseOrigin,
  writeConsumerOriginProfile,
} from 'stitchdevkit';
import { collectProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { revokeReleaseOrigin } from '../../src/release-origin-publish.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import {
  NodeUpdateResultSchema,
  nodeUpdateExitCode,
} from '../src/node/update/contract.ts';
import { readNodeEngineFreshness } from '../src/node/update/engine-freshness.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import {
  configured,
  projectNodeUpdateExecutable,
  verified,
} from './fixtures/node-update-node.ts';
import { createUpdateNode, offerUpdateRelease } from './fixtures/node-update-origin.ts';

async function verificationChildPid(file: string): Promise<number | null> {
  const raw = await untilRead(
    () =>
      readFile(file, 'utf8').catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
          return null;
        throw error;
      }),
    (text) => text !== null && /^\d+$/.test(text),
    3_000,
    'the verification child published its pid',
  ).catch(() => null);
  return raw === null ? null : Number(raw);
}

test('native devkit check SIGINT has one cancelled terminal DTO and reaps the verification child', async () => {
  const node = await configured();
  const marker = path.join(node.root, 'native-verification.pid');
  await projectNodeUpdateExecutable(
    node,
    `#!/bin/sh\nprintf '%s' $$ > '${marker}'\nexec /bin/sleep 30\n`,
  );
  const previous = await readlink(path.join(node.libraryRoot, 'current'));
  const child = spawnUnderTest(
    [
      process.execPath,
      path.resolve(import.meta.dir, '../src/devkit-cli.ts'),
      'update',
      '--check',
      '--json',
    ],
    {
      env: { ...Bun.env, DEVKIT_NODE_ROOT: node.targetRoot },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 5_000,
    },
  );
  const output = collectProcess(child);
  const pid = await verificationChildPid(marker);
  child.kill('SIGINT');
  const { stdout, stderr, exitCode } = await output;
  expect(pid).not.toBeNull();
  expect(exitCode).toBe(130);
  expect(stderr).toBe('');
  expect(NodeUpdateResultSchema.parse(JSON.parse(stdout))).toMatchObject({
    status: 'cancelled',
    mode: 'check',
    stage: 'self-verification',
  });
  if (pid === null) throw new Error('Verification child did not start');
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(previous);
  expect(await Bun.file(path.join(node.stateRoot, 'node-update.json')).exists()).toBe(
    false,
  );
});

test('check retains the revoked canonical binding revision floor even without a replica receipt', async () => {
  const node = await configured();
  const oldRoot = path.join(node.root, 'old-delivery');
  await replicateReleaseOrigin({
    sourceRoot: node.originRoot,
    targetRoot: oldRoot,
    publicKeyPem: node.publicKeyPem,
    source: 'old signed snapshot',
  });
  await offerUpdateRelease({ ...node, version: '3.0.0' });
  const head = await readReleaseOrigin({
    originRoot: node.originRoot,
    publicKeyPem: node.publicKeyPem,
  });
  if (head.status !== 'ok') throw new Error('Expected signed authority');
  await revokeReleaseOrigin({
    originRoot: node.originRoot,
    privateKeyPem: node.privateKeyPem,
    producerId: 'fixture',
    version: '3.0.0',
    releaseDigest: head.manifest.releaseDigest,
    reason: 'fixture authority revoked',
  });
  await writeConsumerOriginProfile({
    platform: 'linux',
    targetRoot: node.targetRoot,
    originRoot: node.originRoot,
    publicKeyPath: node.publicKeyPath,
  });
  const profileFile = path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json');
  const profile = HostAppsProfileSchema.parse(
    JSON.parse(await readFile(profileFile, 'utf8')),
  );
  profile.surfaceUpdateSource = { kind: 'local', root: oldRoot };
  await writeFile(profileFile, JSON.stringify(profile));
  const result = await runNodeUpdate({
    request: { mode: 'check' },
    targetRoot: node.targetRoot,
    verify: verified,
  });
  expect(result).toMatchObject({
    status: 'origin-behind',
    target: { version: '2.0.0', revision: 1 },
    selfVerification: 'not-run',
  });
  expect(await Bun.file(path.join(node.originRoot, 'replica.json')).exists()).toBe(false);
});

test('check prefers the newer delivered signed authority while preserving the older installed proof', async () => {
  const node = await createUpdateNode('1.0.0');
  const replicaRoot = path.join(node.root, 'replica');
  await offerUpdateRelease({ ...node, version: '1.0.0' });
  await replicateReleaseOrigin({
    sourceRoot: node.originRoot,
    targetRoot: replicaRoot,
    publicKeyPem: node.publicKeyPem,
    source: 'old authority',
  });
  await writeConsumerOriginProfile({
    platform: 'linux',
    targetRoot: node.targetRoot,
    originRoot: replicaRoot,
    publicKeyPath: node.publicKeyPath,
  });
  await writeFile(
    path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json'),
    JSON.stringify(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture',
        environment: 'development',
        stateRoot: node.stateRoot,
        surfaceUpdateSource: { kind: 'local', root: node.originRoot },
      }),
    ),
  );
  await offerUpdateRelease({ ...node, version: '2.0.0' });
  const fresh = await readNodeEngineFreshness({ targetRoot: node.targetRoot });
  if (
    !fresh.authorityVersion ||
    !fresh.authorityRevision ||
    !fresh.authorityReleaseDigest
  )
    throw new Error('Expected signed old authority');
  const available = {
    version: fresh.authorityVersion,
    revision: fresh.authorityRevision,
    releaseDigest: fresh.authorityReleaseDigest,
  };
  const verify = async ({ version }: { version: string }) => ({
    ...(await verified({ version })),
    available,
  });
  const previousHead = await readFile(path.join(replicaRoot, 'channels/stable.json'));
  const result = await runNodeUpdate({
    request: { mode: 'check' },
    targetRoot: node.targetRoot,
    verify,
  });
  expect(result).toMatchObject({
    status: 'available',
    target: { version: '2.0.0', revision: 2 },
    available: { version: '2.0.0', revision: 2 },
    proof: { available: { version: '1.0.0', revision: 1 } },
  });
  let human = '';
  expect(
    await runDevkitCli({
      args: ['update', '--check'],
      location: { targetRoot: node.targetRoot },
      stdout: (text) => {
        human += text;
      },
      stderr: () => {},
      update: (input) => runNodeUpdate({ ...input, verify }),
    }),
  ).toBe(0);
  expect(human).toContain('1.0.0 → 2.0.0');
  expect(await readFile(path.join(replicaRoot, 'channels/stable.json'))).toEqual(
    previousHead,
  );
});

test('check cancellation during the actual verification child exits 130 and reaps it without changing active state', async () => {
  const node = await configured();
  const childMarker = path.join(node.root, 'verification-child.pid');
  await projectNodeUpdateExecutable(
    node,
    `#!/bin/sh\nprintf '%s' $$ > '${childMarker}'\nexec /bin/sleep 30\n`,
  );
  const previous = await readlink(path.join(node.libraryRoot, 'current'));
  const controller = new AbortController();
  const pending = runNodeUpdate({
    request: { mode: 'check' },
    targetRoot: node.targetRoot,
    signal: controller.signal,
  });
  const childPid = await verificationChildPid(childMarker);
  controller.abort(new Error('fixture verification cancellation'));
  const result = await pending;
  expect(childPid).not.toBeNull();
  expect(result).toMatchObject({
    status: 'cancelled',
    stage: 'self-verification',
    selfVerification: 'not-run',
  });
  expect(nodeUpdateExitCode(result)).toBe(130);
  if (childPid === null) throw new Error('Verification child did not start');
  expect(() => process.kill(childPid, 0)).toThrow();
  expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(previous);
  expect(await Bun.file(path.join(node.stateRoot, 'node-update.json')).exists()).toBe(
    false,
  );
  expect(
    await Bun.file(path.join(node.root, 'replica/channels/stable.json')).exists(),
  ).toBe(false);
});
