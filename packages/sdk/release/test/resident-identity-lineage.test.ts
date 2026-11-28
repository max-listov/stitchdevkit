import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  executeHostAppsIdentityCutover,
  previewHostAppsIdentityCutover,
} from '../src/host-apps/identity-cutover.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../src/node/observation/policy.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../src/node/read/read-only-local.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { createIdentityCutoverFixture } from './fixtures/identity-cutover.ts';

test('an actual cutover is read through resident and declared StitchKit ingress', async () => {
  const f = await createIdentityCutoverFixture();
  const preview = await previewHostAppsIdentityCutover(f);
  if (preview.status !== 'ready') throw new Error('cutover must be ready');
  const committed = await executeHostAppsIdentityCutover({
    ...f,
    request: {
      ...f.request,
      requestId: randomUUID(),
      expectedPreviewDigest: preview.digest,
    },
  });
  if (committed.status !== 'committed') throw new Error('cutover must commit');
  const profileFile = path.join(f.root, 'profile.json');
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture',
      environment: 'production',
      stateRoot: f.stateRoot,
    }),
  );
  const service = await startResidentNodeReadService({
    profileFile,
    socketPath: path.join(f.root, 'resident.sock'),
  });
  try {
    const client = createNodeReadOnlyClient({
      delivery: createLocalResidentNodeReadDelivery({ socketPath: service.socketPath }),
    });
    const local = await client.call(
      nodeReadRequest({
        operation: 'node-targets-read',
        lineage: { after: null, limit: 100 },
      }),
    );
    expect(local).toMatchObject({
      status: 'supported',
      response: {
        status: 'ok',
        operation: 'node-targets-read',
        result: {
          lineage: {
            status: 'ok',
            complete: true,
            records: [
              {
                receiptId: committed.receipt.requestId,
                sourceIdentity: f.source.identity,
                targetIdentity: f.target.identity,
              },
            ],
          },
        },
      },
    });
    const post = (lineage: unknown) =>
      fetch(new URL(NODE_OBSERVATION_INGRESS_PATH, 'http://example.invalid'), {
        unix: service.httpSocketPath,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          id: randomUUID(),
          caller: 'fixture',
          service: NODE_OBSERVATION_SERVICE,
          revision: NODE_OBSERVATION_REVISION,
          operation: 'node-targets-read',
          payload: JSON.stringify({ requestId: randomUUID(), lineage }),
        }),
      });
    const response = await post({ after: null, limit: 1 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'ok',
      operation: 'node-targets-read',
      result: {
        lineage: {
          status: 'ok',
          records: [{ receiptId: committed.receipt.requestId }],
        },
      },
    });
    const refused = await post({ after: null, limit: 101 });
    expect(refused.status).toBe(400);
  } finally {
    await service.close();
  }
});
