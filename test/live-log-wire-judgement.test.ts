import { describe, expect, test } from 'bun:test';
import {
  decodeWireFrame,
  judgeFirstStream,
  judgeResumedStream,
  type WireDelivery,
} from '../scripts/live-log-wire-judgement.ts';

/** One NDJSON line as the wire carries it: the payload is JSON inside base64 inside the frame. */
function line(payload: unknown, cursor?: string): string {
  return JSON.stringify({
    data: Buffer.from(JSON.stringify(payload)).toString('base64'),
    ...(cursor === undefined ? {} : { cursor }),
  });
}

function delivery(
  entries: { type: string; text?: string }[],
  options: { cursor?: string; finished?: boolean; status?: string } = {},
): WireDelivery {
  const { frame, payload } = decodeWireFrame(
    line({ status: options.status ?? 'following', entries }, options.cursor),
  );
  return { frame, payload, commandFinished: options.finished ?? false };
}

describe('reading the wire', () => {
  test('a frame carries its cursor and a payload decoded from base64 JSON', () => {
    const { frame, payload } = decodeWireFrame(
      line({ status: 'following', entries: [{ type: 'line', text: 'hello' }] }, 'cur-1'),
    );
    expect(frame.cursor).toBe('cur-1');
    expect(payload?.entries?.[0]?.text).toBe('hello');
  });

  test('a frame with no data has no payload, and data that is not typed JSON is refused with its text', () => {
    expect(decodeWireFrame(JSON.stringify({ reason: 'ended' })).payload).toBeNull();
    const notJson = JSON.stringify({
      data: Buffer.from('plainly not json').toString('base64'),
    });
    expect(() => decodeWireFrame(notJson)).toThrow(
      'Wire payload is not typed JSON: plainly not json',
    );
    expect(() => decodeWireFrame(line({ entries: [] }))).toThrow('not typed JSON');
  });
});

describe('the first stream is judged while the command runs', () => {
  test('stdout seen before completion, with a cursor to resume from, passes', () => {
    const first = [
      delivery([{ type: 'line', text: 'wire-live-stdout' }], { cursor: 'c1' }),
      delivery([], { cursor: 'c2' }),
    ];
    const { firstOutput, cursor } = judgeFirstStream(first);
    expect(firstOutput.payload?.entries?.[0]?.text).toBe('wire-live-stdout');
    expect(first.indexOf(firstOutput)).toBe(0);
    expect(cursor).toBe('c2');
  });

  test('stdout that arrived after the command finished is not live output', () => {
    expect(() =>
      judgeFirstStream([
        delivery([{ type: 'line', text: 'wire-live-stdout' }], {
          cursor: 'c1',
          finished: true,
        }),
      ]),
    ).toThrow('stdout did not arrive through Wire before command completion');
    expect(() => judgeFirstStream([delivery([{ type: 'line', text: 'other' }])])).toThrow(
      'stdout did not arrive',
    );
  });

  test('a stream that exposes no cursor cannot be resumed', () => {
    expect(() =>
      judgeFirstStream([delivery([{ type: 'line', text: 'wire-live-stdout' }])]),
    ).toThrow('Wire stream did not expose an owner cursor');
  });
});

describe('the resumed stream is judged after the command ended', () => {
  const stderr = delivery([{ type: 'line', text: 'wire-live-stderr' }]);
  const ended = delivery([], { status: 'ended' });

  test('stderr after the cursor, no replay and a terminal completion pass', () => {
    expect(() => judgeResumedStream([stderr, ended])).not.toThrow();
  });

  test('each way it can be wrong has its own refusal', () => {
    expect(() => judgeResumedStream([ended])).toThrow('lost stderr provenance');
    expect(() =>
      judgeResumedStream([
        delivery([{ type: 'line', text: 'wire-live-stdout' }]),
        stderr,
        ended,
      ]),
    ).toThrow('replayed bytes before its cursor');
    expect(() => judgeResumedStream([stderr])).toThrow(
      'did not deliver terminal completion',
    );
  });
});
