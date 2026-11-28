import { z } from 'zod';

const WireFrameSchema = z
  .object({
    data: z.string().optional(),
    cursor: z.string().nullable().optional(),
    reason: z.string().optional(),
    failure: z.string().optional(),
  })
  .loose();
const FollowPayloadSchema = z
  .object({
    status: z.string(),
    entries: z
      .array(
        z
          .object({
            type: z.string(),
            text: z.string().optional(),
            stream: z.enum(['engine', 'stdout', 'stderr']).optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();

type WireFrame = z.infer<typeof WireFrameSchema>;
type FollowPayload = z.infer<typeof FollowPayloadSchema>;

/** One frame off the wire, its decoded payload, and whether the producing command had finished when it arrived. */
export interface WireDelivery {
  frame: WireFrame;
  payload: FollowPayload | null;
  commandFinished: boolean;
}

/** One NDJSON line of the wire: the frame, and its base64 `data` decoded into the typed follow payload. */
export function decodeWireFrame(line: string): {
  frame: WireFrame;
  payload: FollowPayload | null;
} {
  const frame = WireFrameSchema.parse(JSON.parse(line));
  const decoded = frame.data ? Buffer.from(frame.data, 'base64').toString('utf8') : null;
  if (!decoded) return { frame, payload: null };
  try {
    return { frame, payload: FollowPayloadSchema.parse(JSON.parse(decoded)) };
  } catch (error) {
    throw new Error(`Wire payload is not typed JSON: ${decoded.slice(0, 1_200)}`, {
      cause: error,
    });
  }
}

/**
 * The first stream is judged while the command still runs: the command's stdout must have
 * crossed the wire before the command completed, and the stream must expose the owner cursor a
 * second stream resumes from.
 */
export function judgeFirstStream(first: readonly WireDelivery[]): {
  firstOutput: WireDelivery;
  cursor: string;
} {
  const firstOutput = first.find((delivery) =>
    delivery.payload?.entries?.some((entry) => entry.text === 'wire-live-stdout'),
  );
  if (!firstOutput || firstOutput.commandFinished) {
    throw new Error('stdout did not arrive through Wire before command completion');
  }
  const cursor = [...first].reverse().find((delivery) => delivery.frame.cursor)
    ?.frame.cursor;
  if (!cursor) throw new Error('Wire stream did not expose an owner cursor');
  return { firstOutput, cursor };
}

/**
 * The resumed stream, started from the cursor after the command ended: stderr, which was
 * written after the cursor, must arrive with its provenance; nothing before the cursor may be
 * replayed; and the terminal completion must be delivered.
 */
export function judgeResumedStream(resumed: readonly WireDelivery[]): void {
  const entries = resumed.flatMap((delivery) => delivery.payload?.entries ?? []);
  if (!entries.some((entry) => entry.text === 'wire-live-stderr')) {
    throw new Error('resumed Wire stream lost stderr provenance');
  }
  if (entries.some((entry) => entry.text === 'wire-live-stdout')) {
    throw new Error('resumed Wire stream replayed bytes before its cursor');
  }
  if (!resumed.some((delivery) => delivery.payload?.status === 'ended')) {
    throw new Error('resumed Wire stream did not deliver terminal completion');
  }
}
