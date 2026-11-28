import { expect, test } from 'bun:test';
import path from 'node:path';
import { until } from '../../../../test/fixtures/until.ts';
import { unregisterHostAppsDeployment } from '../src/host-apps/catalog.ts';
import {
  createHostAppsPresentationAssetReader,
  readHostAppsPresentationAsset,
  readHostAppsPresentations,
} from '../src/host-apps/presentation.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../src/node/read/read-only-local.ts';
import { installedNodeReadHandlers } from '../src/node/resident/node-read-handlers.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import {
  createPresentationNodeFixture,
  identity,
  PNG,
  sha256,
  writeNodeProfile,
} from './fixtures/host-apps-presentation.ts';

test('a new picture request during a pass uses the next active catalog', async () => {
  const { root, catalogFile, releaseRoot } = await createPresentationNodeFixture({
    version: 1,
    asset: 'docs/face.png',
  });
  await Bun.write(path.join(releaseRoot, 'docs', 'face.png'), PNG);
  const profileFile = await writeNodeProfile(root, catalogFile);
  const { handlers } = await installedNodeReadHandlers({
    profileFile,
    lifetime: new AbortController().signal,
  });
  const firstScanned = Promise.withResolvers<void>();
  const finishFirst = Promise.withResolvers<void>();
  let passes = 0;
  const presentationAsset = createHostAppsPresentationAssetReader(async () => {
    const pass = ++passes;
    const faces = await readHostAppsPresentations(catalogFile);
    if (pass === 1) {
      firstScanned.resolve();
      await finishFirst.promise;
    }
    return faces;
  });
  const socketPath = path.join(root, 'read.sock');
  const service = await startResidentNodeReadService({
    socketPath,
    handlers: { ...handlers, presentationAsset },
  });
  const client = createNodeReadOnlyClient({
    delivery: createLocalResidentNodeReadDelivery({ socketPath }),
  });
  const read = (sha256: string) =>
    client.call(
      nodeReadRequest({ operation: 'host-apps-presentation-asset-read', sha256 }),
    );
  const sha = sha256(PNG);
  try {
    const early = read(sha);
    await firstScanned.promise;
    expect((await unregisterHostAppsDeployment({ catalogFile, identity })).removed).toBe(
      true,
    );
    const digests = [sha, ...['a', 'b', 'c'].map((hex) => hex.repeat(64))];
    const late = digests.map(read);
    await until(() => service.inFlight().residentRead === 1 + digests.length, 1_500);
    expect(passes).toBe(1);
    finishFirst.resolve();
    expect(await early).toMatchObject({
      status: 'supported',
      response: { status: 'ok', result: { status: 'resolved', sha256: sha } },
    });
    for (const reply of await Promise.all(late))
      expect(reply).toMatchObject({
        status: 'supported',
        response: { status: 'ok', result: { status: 'presentation-asset-unknown' } },
      });
    expect(passes).toBe(2);
  } finally {
    finishFirst.resolve();
    await service.close();
  }
});

test('a concurrent retry retains one picture reply and a conflicting payload is refused', async () => {
  const { root, catalogFile, releaseRoot } = await createPresentationNodeFixture({
    version: 1,
    asset: 'docs/face.png',
  });
  await Bun.write(path.join(releaseRoot, 'docs', 'face.png'), PNG);
  const { handlers } = await installedNodeReadHandlers({
    profileFile: await writeNodeProfile(root, catalogFile),
    lifetime: new AbortController().signal,
  });
  const finish = Promise.withResolvers<void>();
  const processor = createResidentNodeReadProcessor({
    handlers: {
      ...handlers,
      presentationAsset: async (sha256) => {
        await finish.promise;
        return readHostAppsPresentationAsset(
          await readHostAppsPresentations(catalogFile),
          sha256,
        );
      },
    },
  });
  const request = nodeReadRequest({
    operation: 'host-apps-presentation-asset-read',
    sha256: sha256(PNG),
  });
  const first = processor(null, request);
  const retries = Array.from({ length: 7 }, () => processor(null, request));
  const conflicting = processor(null, { ...request, sha256: 'a'.repeat(64) });
  const extra = processor(null, request);
  finish.resolve();
  expect(await conflicting).toMatchObject({
    status: 'refused',
    requestId: request.requestId,
    reason: 'request-id-conflict',
  });
  expect(await extra).toMatchObject({ status: 'unavailable', reason: 'overloaded' });
  const response = await first;
  expect(response).toMatchObject({
    status: 'ok',
    result: { status: 'resolved', sha256: request.sha256 },
  });
  expect(await Promise.all(retries)).toEqual(Array(7).fill(response));
  expect(await processor(null, request)).toEqual(response);
  expect(processor.metrics()).toMatchObject({
    requests: 11,
    executions: 1,
    replayHits: 8,
    singleflightHits: 0,
    overloads: 1,
    activeRequests: 0,
    retainedResponses: 1,
    retainedBytes: Buffer.byteLength(JSON.stringify(response)) + 1,
  });
});
