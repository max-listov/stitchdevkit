import {
  LOCAL_API_VERSION,
  type StreamItem,
  type WireClient,
  type WireFeed,
} from '@stitchwire/client';

/** One SSE block carrying whatever the transport puts in it. */
export function serviceStreamBlock(envelope: unknown): string {
  return `data: ${JSON.stringify(envelope)}\n\n`;
}

/**
 * A client whose `stream` replays the blocks a node would have written.
 *
 * The shape under test is the reader, so the transport is the one thing faked:
 * the framing, the envelope and the item schema are all this package's, and every
 * one of them was being restated by a consumer that had no ready client.
 */
type StreamingClient = Pick<WireClient, 'invokeService' | 'stream'>;

export function replayedServiceStream(blocks: readonly string[]): {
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
