import { describe, expect, test } from 'bun:test';
import { LOCAL_API_VERSION, type StreamItem, type WireFeed } from '@stitchwire/client';
import { z } from 'zod';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import { observeNodeWorktree } from '../src/node/observation/wire-client.ts';
import type { WorktreeFrame } from '../src/node/worktree/observer.ts';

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

/** One SSE block carrying whatever the transport puts in it. */
function block(envelope: unknown): string {
  return `data: ${JSON.stringify(envelope)}\n\n`;
}

/**
 * A client whose `stream` replays the blocks a node would have written.
 *
 * The shape under test is the reader, so the transport is the one thing faked:
 * the framing, the envelope and the item schema are all this package's, and every
 * one of them was being restated by a consumer that had no ready client.
 */
type StreamingClient = Parameters<typeof observeNodeWorktree>[0]['client'];

function client(blocks: readonly string[]): {
  transport: StreamingClient;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  const transport: StreamingClient = {
    invokeService: () => {
      throw new Error('a stream operation must not go through invokeService');
    },
    stream: (request) => {
      calls.push(request);
      let index = 0;
      const done: IteratorResult<StreamItem> = { done: true, value: undefined };
      const feed: WireFeed<StreamItem> = {
        next: async () => {
          const value = blocks[index];
          index += 1;
          if (value === undefined) return done;
          const data = new TextEncoder().encode(value);
          return {
            done: false,
            value: {
              kind: 'chunk',
              /*
               * The protocol frame is carried as well as the bytes, because the
               * reader under test is handed a real item and not a convenient
               * half of one: a fake that omits it would typecheck only while
               * nothing in the path looks at it.
               */
              frame: {
                v: LOCAL_API_VERSION,
                streamId: '80000000-0000-4000-8000-000000000008',
                from: 'example-node',
                seq: index,
                channel: 'data',
                encoding: 'base64',
                data: Buffer.from(data).toString('base64'),
                bytes: data.byteLength,
                cursor: null,
              },
              data,
            },
          };
        },
        return: async () => done,
        close: () => undefined,
        [Symbol.asyncIterator]: () => feed,
      };
      return feed;
    },
  };
  return { transport, calls };
}

async function collect(frames: AsyncGenerator<WorktreeFrame>): Promise<WorktreeFrame[]> {
  const received: WorktreeFrame[] = [];
  for await (const value of frames) received.push(value);
  return received;
}

describe('a worktree stream a consumer need not assemble', () => {
  test('a typed watcher failure is not a successful stream end', async () => {
    const observation = observeNodeWorktree({
      client: client([
        block({ type: 'data', data: frame(1, 'opened') }),
        block({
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
    const fake = client([
      block({ type: 'data', data: frame(1, 'opened') }),
      block({ type: 'data', data: frame(2, 'changed') }),
      block({ type: 'end' }),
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
      client: client([
        block({ type: 'data', data: frame(1, 'opened') }),
        ': heartbeat\n\n',
        'data:\n\n',
        block({ type: 'data', data: frame(2, 'changed') }),
        block({ type: 'end' }),
      ]).transport,
      target: 'example-node',
      root: '/srv/example',
    });
    expect((await collect(observation.frames)).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  test('nothing is yielded after the end, whatever follows it', async () => {
    const observation = observeNodeWorktree({
      client: client([
        block({ type: 'data', data: frame(1, 'opened') }),
        block({ type: 'end' }),
        block({ type: 'data', data: frame(2, 'changed') }),
      ]).transport,
      target: 'example-node',
      root: '/srv/example',
    });
    expect((await collect(observation.frames)).map((entry) => entry.seq)).toEqual([1]);
  });

  test('a frame that does not match the declared shape is refused, not passed on', async () => {
    const observation = observeNodeWorktree({
      client: client([block({ type: 'data', data: { schema: 'something-else' } })])
        .transport,
      target: 'example-node',
      root: '/srv/example',
    });
    await expect(collect(observation.frames)).rejects.toThrow();
  });
});
