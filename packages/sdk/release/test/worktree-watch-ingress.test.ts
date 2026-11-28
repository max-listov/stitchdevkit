import { expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../src/node/observation/policy.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { createWorktreeObservationService } from '../src/node/worktree/observation-service.ts';
import { observeWorktree } from '../src/node/worktree/observer.ts';
import { createWorktreeGit } from '../src/node/worktree/read.ts';

const tempRoot = temporaryRoots();

function post(socketPath: string, operation: string, payload: Record<string, unknown>) {
  const raw = JSON.stringify({
    v: 1,
    id: crypto.randomUUID(),
    caller: 'reader',
    service: NODE_OBSERVATION_SERVICE,
    revision: NODE_OBSERVATION_REVISION,
    operation,
    payload: JSON.stringify({ requestId: crypto.randomUUID(), ...payload }),
  });
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const call = request(
      {
        socketPath,
        path: NODE_OBSERVATION_INGRESS_PATH,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
        },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
        });
        response.once('error', reject);
        response.once('end', () => resolve({ status: response.statusCode ?? 0, text }));
      },
    );
    call.setTimeout(2000, () => call.destroy(new Error('ingress deadline')));
    call.once('error', reject);
    call.end(raw);
  });
}

test('ENOSPC is isolated from observation, receipt and log reads over the declared ingress', async () => {
  const root = await tempRoot('watch-ingress-');
  await mkdir(path.join(root, '.git'));
  let exhausted = true;
  let attempts = 0;
  const worktree = createWorktreeObservationService({
    declaredRoots: async () => [root],
    git: () => createWorktreeGit(root),
    lifetimeMs: 30,
    observe: (options) =>
      observeWorktree({
        ...options,
        git: async (args) => ({ code: args[0] === 'status' ? 0 : 1, stdout: '' }),
        watchFactory: () => {
          attempts += 1;
          if (exhausted)
            throw Object.assign(new Error('inotify budget exhausted'), {
              code: 'ENOSPC',
            });
          return { close() {} };
        },
      }),
  });
  const service = await startResidentNodeReadService({
    socketPath: path.join(root, 'resident.sock'),
    worktree,
    handlers: {
      snapshot: async () => ({}),
      failures: async () => ({}),
      targets: async () => ({}),
      plane: async () => ({}),
      ports: async () => ({}),
      routes: async () => ({}),
      databases: async () => ({}),
      publications: async () => ({}),
      observations: async () => ({
        schema: 'node-release-observation-page/v1',
        status: 'ok',
        records: [],
        byteLength: 0,
        nextCursor: null,
      }),
      receipt: async () => ({
        schema: 'node-release-receipt-read/v1',
        status: 'unknown-reference',
      }),
      log: async () => ({
        schema: 'node-release-log-read/v1',
        status: 'unknown-reference',
      }),
    },
  });
  try {
    const failure = await post(service.httpSocketPath, 'worktree-observe', {
      root,
      witnesses: [],
    });
    expect(failure.text).toContain('WORKTREE_WATCH_UNAVAILABLE');
    expect(failure.text).not.toContain('"type":"end"');
    expect(worktree.open()).toEqual({});
    const reads = await Promise.all([
      post(service.httpSocketPath, 'node-release-observation-read', {
        after: null,
        limit: 1,
      }),
      post(service.httpSocketPath, 'node-release-receipt-read', {
        reference: `nrr1_${'a'.repeat(43)}`,
        maxBytes: 4096,
      }),
      post(service.httpSocketPath, 'node-release-log-read', {
        reference: `nrl1_${'b'.repeat(43)}`,
        after: null,
        maxBytes: 4096,
        maxLines: 10,
      }),
    ]);
    for (const [index, read] of reads.entries()) {
      expect(read.status).toBe(200);
      expect(JSON.parse(read.text)).toMatchObject({
        status: 'ok',
        result: {
          schema: [
            'node-release-observation-page/v1',
            'node-release-receipt-read/v1',
            'node-release-log-read/v1',
          ][index],
        },
      });
    }
    // sleeps: a quiet window: an exhausted ingress must not be retried within it.
    await Bun.sleep(150);
    expect(attempts).toBe(1);
    exhausted = false;
    const recovery = await post(service.httpSocketPath, 'worktree-observe', {
      root,
      witnesses: [],
    });
    expect(recovery.text).toContain('"reason":"opened"');
    expect(recovery.text).toContain('"type":"end"');
    expect(attempts).toBe(2);
    expect(worktree.open()).toEqual({});
  } finally {
    await service.close();
  }
});
