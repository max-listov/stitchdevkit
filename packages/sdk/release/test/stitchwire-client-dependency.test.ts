import { expect, test } from 'bun:test';
import path from 'node:path';
import { createWireClient, WireClientError } from '@stitchwire/client';
import { LOCAL_API_VERSION } from '@stitchwire/client/contracts';
import { UnixClientTransportError } from 'stitchkit/server';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DEV_SDK_VERSION_PATTERN } from '../../src/dev-sdk/contract.ts';
import {
  DependencyMetadataSchema,
  installedDependency,
} from '../../src/installed-dependency.ts';

const roots = temporaryRoots();

test('the published Door 7 client shares the SDK installation of each peer', async () => {
  const root = path.resolve(import.meta.dir, '../..');
  const sdk = DependencyMetadataSchema.parse(
    await Bun.file(path.join(root, 'package.json')).json(),
  );
  const wire = await installedDependency('@stitchwire/client', root);
  if (!wire) throw new Error('StitchWire client is missing');
  /* A dev build stands in for the release the pin names, and no range admits its own number. */
  const releaseOf = (name: string, installed: string) =>
    DEV_SDK_VERSION_PATTERN.test(installed)
      ? (sdk.dependencies[name] ?? installed)
      : installed;
  const { name: wireName, version: wireVersion } = wire.metadata;
  const pinned = sdk.dependencies[wireName];
  expect(pinned).toBe(releaseOf(wireName, wireVersion));
  /* The repository's own scripts import the client too: one version in both manifests. */
  const repository = await Bun.file(path.join(root, '../../package.json')).json();
  expect(repository.devDependencies?.[wireName]).toBe(pinned);
  expect(wire.metadata.dependencies).toEqual({});
  expect(LOCAL_API_VERSION).toBe(7);
  for (const name of ['stitchkit', 'zod']) {
    const range = wire.metadata.peerDependencies[name];
    const sdkPeer = await installedDependency(name, root);
    const wirePeer = await installedDependency(name, wire.root);
    if (!range || !sdkPeer || !wirePeer) throw new Error(`Missing client peer: ${name}`);
    expect(wirePeer.root).toBe(sdkPeer.root);
    expect(Bun.semver.satisfies(releaseOf(name, sdkPeer.metadata.version), range)).toBe(
      true,
    );
  }
});

test('a StitchKit transport error from the client has the SDK class identity', async () => {
  const wire = createWireClient({
    socketPath: absentPath(await roots('wire-client-'), 'disconnected.sock'),
  });
  try {
    const failure = await wire
      .invokeService({
        to: 'peer',
        service: 'example.catalog',
        revision: '1',
        operation: 'lookup',
        payload: '{}',
        timeoutMs: 500,
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WireClientError);
    expect(failure instanceof WireClientError && failure.cause).toBeInstanceOf(
      UnixClientTransportError,
    );
  } finally {
    wire.close();
  }
});
