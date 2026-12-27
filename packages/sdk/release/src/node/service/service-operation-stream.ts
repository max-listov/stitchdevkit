import { z } from 'zod';
import { parseJsonOrNull } from '../../../../src/json-text.ts';

/** The transport owns this extensible envelope; consumers validate only its payload. */
const ServiceStreamEnvelopeSchema = z.looseObject({
  type: z.string(),
  data: z.unknown().optional(),
  error: z.looseObject({ code: z.string(), message: z.string().optional() }).optional(),
});

export type ServiceOperationStream<Item> = {
  frames: AsyncGenerator<Item>;
  close: () => void;
};

/** Decode one descriptor-bound SSE operation without exposing transport framing to consumers. */
export function createServiceOperationStream<Item>(input: {
  open(signal: AbortSignal): Promise<Response>;
  item: z.ZodType<Item>;
  maxFrameBytes: number;
  signal?: AbortSignal;
  name: string;
}): ServiceOperationStream<Item> {
  const controller = new AbortController();
  if (input.signal?.aborted) controller.abort();
  else
    input.signal?.addEventListener('abort', () => controller.abort(), {
      once: true,
    });

  async function* frames(): AsyncGenerator<Item> {
    if (controller.signal.aborted) return;
    let response: Response;
    try {
      response = await input.open(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      throw error;
    }
    const body = response.body;
    if (!response.ok) {
      const payload: unknown = await response.json();
      const error = ServiceStreamEnvelopeSchema.partial().safeParse(payload);
      throw new Error(
        error.success
          ? (error.data.error?.code ?? `${input.name}-http-${response.status}`)
          : `${input.name}-http-${response.status}`,
      );
    }
    if (body === null) throw new Error(`${input.name}-without-body`);
    const decoder = new TextDecoder();
    let buffered = '';
    let ended = false;
    try {
      for await (const chunk of body) {
        buffered += decoder.decode(chunk, { stream: true });
        if (buffered.length > input.maxFrameBytes * 2 && !buffered.includes('\n\n'))
          throw new Error(
            `${input.name}-frame-unbounded: ${buffered.length} bytes with no frame boundary, ` +
              `past the declared frame bound of ${input.maxFrameBytes}`,
          );
        const boundary = buffered.lastIndexOf('\n\n');
        if (boundary === -1) continue;
        const complete = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        for (const block of complete.split('\n\n')) {
          const item = serviceStreamItem(block, input.item);
          if (item === 'end') {
            ended = true;
            return;
          }
          if (item !== null) yield item;
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      throw error;
    }
    if (!controller.signal.aborted && !ended)
      throw new Error(`${input.name}-truncated-before-end`);
  }

  return { frames: frames(), close: () => controller.abort() };
}

function serviceStreamItem<Item>(
  block: string,
  schema: z.ZodType<Item>,
): Item | 'end' | null {
  const line = block.split('\n').find((entry) => entry.startsWith('data:'));
  if (line === undefined) return null;
  const text = line.slice('data:'.length).trim();
  if (text.length === 0) return null;
  const envelope = ServiceStreamEnvelopeSchema.safeParse(parseJsonOrNull(text));
  if (!envelope.success) return null;
  if (envelope.data.type === 'error')
    throw new Error(envelope.data.error?.code ?? 'service-stream-failed');
  if (envelope.data.type === 'end') return 'end';
  if (envelope.data.type !== 'data') return null;
  return schema.parse(envelope.data.data);
}
