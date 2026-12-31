import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import { observeNodeWorktree } from '../src/node/observation/wire-client.ts';
import type { WorktreeFrame } from '../src/node/worktree/observer.ts';
import {
  replayedServiceStream,
  serviceStreamBlock,
} from './fixtures/replayed-service-stream.ts';

const SHA = 'f'.repeat(40);

/** What the reader asked the transport for, read rather than asserted. */
const StreamCallSchema = z.looseObject({
  to: z.string(),
  source: z.looseObject({
    kind: z.literal('service'),
    service: z.string(),
    revision: z.string(),
    operation: z.string(),
    payload: z.string(),
  }),
});

function frame(seq: number, reason: 'opened' | 'changed'): WorktreeFrame {
  return {
    schema: 'node-worktree-frame/v1',
    seq,
    reason,
    observedAt: '2026-09-15T08:00:00.000Z',
    changedPaths: reason === 'opened' ? [] : ['streamed.txt'],
    changedPathsSeen: reason === 'opened' ? 0 : 1,
    changedPathsTruncated: false,
    summary: {
      schema: 'node-worktree-summary/v1',
      head: SHA,
      branch: 'main',
      changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, renamed: 0 },
      witnesses: [],
      revision: 'a'.repeat(64),
    },
  };
}

async function collect(frames: AsyncGenerator<WorktreeFrame>): Promise<WorktreeFrame[]> {
  const received: WorktreeFrame[] = [];
  for await (const value of frames) received.push(value);
  return received;
}

describe('a worktree stream a consumer need not assemble', () => {
  test('a typed watcher failure is not a successful stream end', async () => {
    const observation = observeNodeWorktree({
      client: replayedServiceStream([
        serviceStreamBlock({ type: 'data', data: frame(1, 'opened') }),
        serviceStreamBlock({
          type: 'error',
          error: { code: 'WORKTREE_WATCH_UNAVAILABLE', message: 'unavailable' },
        }),
      ]).transport,
      target: 'example-node',
      root: '/srv/example',
    });
    await expect(collect(observation.frames)).rejects.toThrow(
      'WORKTREE_WATCH_UNAVAILABLE',
    );
  });
  test('frames arrive parsed, and the declared operation is the one asked for', async () => {
    const fake = replayedServiceStream([
      serviceStreamBlock({ type: 'data', data: frame(1, 'opened') }),
      serviceStreamBlock({ type: 'data', data: frame(2, 'changed') }),
      serviceStreamBlock({ type: 'end' }),
    ]);
    const observation = observeNodeWorktree({
      client: fake.transport,
      target: 'example-node',
      root: '/srv/example',
      witnesses: ['dist'],
      requestId: '90000000-0000-4000-8000-000000000009',
    });
    const frames = await collect(observation.frames);
    expect(frames.map((entry) => entry.reason)).toEqual(['opened', 'changed']);
    expect(frames[1]?.changedPaths).toEqual(['streamed.txt']);
    const call = StreamCallSchema.parse(fake.calls[0]);
    expect(call.to).toBe('example-node');
    expect(call.source.service).toBe(NODE_OBSERVATION_DESCRIPTOR.service);
    expect(call.source.revision).toBe(NODE_OBSERVATION_DESCRIPTOR.revision);
    expect(call.source.operation).toBe('worktree-observe');
    expect(JSON.parse(call.source.payload)).toEqual({
      requestId: '90000000-0000-4000-8000-000000000009',
      root: '/srv/example',
      witnesses: ['dist'],
    });
  });

  test('a heartbeat is not the end of the stream', async () => {
    /*
     * The two arrive looking identical — a block with no item in it — and lead to
     * opposite actions. Read as the end, a heartbeat closes a live subscription
     * every five seconds, which is exactly as often as the node sends one.
     */
    const observation = observeNodeWorktree({
      client: replayedServiceStream([
        serviceStreamBlock({ type: 'data', data: frame(1, 'opened') }),
        ': heartbeat\n\n',
        'data:\n\n',
        serviceStreamBlock({ type: 'data', data: frame(2, 'changed') }),
        serviceStreamBlock({ type: 'end' }),
      ]).transport,
      target: 'example-node',
      root: '/srv/example',
    });
    expect((await collect(observation.frames)).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  test('nothing is yielded after the end, whatever follows it', async () => {
    const observation = observeNodeWorktree({
      client: replayedServiceStream([
        serviceStreamBlock({ type: 'data', data: frame(1, 'opened') }),
        serviceStreamBlock({ type: 'end' }),
        serviceStreamBlock({ type: 'data', data: frame(2, 'changed') }),
      ]).transport,
      target: 'example-node',
      root: '/srv/example',
    });
    expect((await collect(observation.frames)).map((entry) => entry.seq)).toEqual([1]);
  });

  test('a frame that does not match the declared shape is refused, not passed on', async () => {
    const observation = observeNodeWorktree({
      client: replayedServiceStream([
        serviceStreamBlock({ type: 'data', data: { schema: 'something-else' } }),
      ]).transport,
      target: 'example-node',
      root: '/srv/example',
    });
    await expect(collect(observation.frames)).rejects.toThrow();
  });
});
