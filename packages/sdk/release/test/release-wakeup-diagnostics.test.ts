import { expect, test } from 'bun:test';
import { z } from 'zod';
import { createReleaseWakeupDiagnostics } from '../src/node/release/wakeup-diagnostics.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const HAN = String.fromCodePoint(0x754c);

function oversizedError(suffix = '') {
  const values = Array.from({ length: 1000 }, () => ({ releaseContent: undefined }));
  const schema = z.array(z.object({ releaseContent: z.object({ status: z.string() }) }));
  const parsed = schema.safeParse(values);
  if (parsed.success) throw new Error('expected an invalid fixture');
  return new z.ZodError(
    parsed.error.issues.map((issue) => ({
      ...issue,
      path: [...issue.path, HAN.repeat(500)],
      message: `${HAN.repeat(500)}\r\n\t\u001b[31m${suffix}`,
    })),
  );
}

test('a thousand schema issues fit one bounded diagnostic line and repeats carry no issue dump', () => {
  const output: string[] = [];
  const logger = createReleaseWakeupDiagnostics((event) =>
    output.push(JSON.stringify(event)),
  );
  const error = oversizedError();
  for (let n = 0; n < 30; n += 1) logger.failed(error);
  expect(output).toHaveLength(30);
  for (const line of output) {
    expect(Buffer.byteLength(line)).toBeLessThan(2048);
    expect(line).not.toMatch(/[\r\n\t]/);
    expect(line).not.toContain('\\u001b');
  }
  expect(JSON.parse(output[0] ?? '{}')).toMatchObject({ attempts: 1, issueCount: 1000 });
  expect(JSON.parse(output[0] ?? '{}').samples).toHaveLength(3);
  expect(JSON.parse(output[29] ?? '{}')).toMatchObject({
    attempts: 30,
    issueCount: 1000,
  });
  expect(JSON.parse(output[29] ?? '{}').samples).toBeUndefined();
});

test('different causes after the same long prefix have different fingerprints before truncation', () => {
  const output: string[] = [];
  const logger = createReleaseWakeupDiagnostics((event) =>
    output.push(JSON.stringify(event)),
  );
  logger.failed(oversizedError('a'));
  logger.failed(oversizedError('b'));
  const [first, second] = output.map((line) => JSON.parse(line));
  expect(first.fingerprint).not.toBe(second.fingerprint);
  expect(first.samples).toEqual(second.samples);
  expect(second.attempts).toBe(1);
});

test('healthy startup emits nothing, success closes a pending incident once, and a new failure starts over', () => {
  const output: string[] = [];
  const logger = createReleaseWakeupDiagnostics((event) =>
    output.push(JSON.stringify(event)),
  );
  logger.recovered();
  expect(output).toEqual([]);
  logger.failed(new Error('offline\nsecond line'));
  logger.failed(new Error('offline\nsecond line'));
  logger.recovered();
  logger.recovered();
  expect(output).toHaveLength(3);
  expect(JSON.parse(output[2] ?? '{}')).toMatchObject({
    event: 'node-release-wakeup-recovered',
    attempts: 2,
  });
  logger.failed(new Error('offline\nsecond line'));
  expect(JSON.parse(output[3] ?? '{}').attempts).toBe(1);
});

test('nested union causes and bigint bounds participate in the full fingerprint', () => {
  const output: string[] = [];
  const logger = createReleaseWakeupDiagnostics((event) =>
    output.push(JSON.stringify(event)),
  );
  const schema = z.union([
    z.object({ kind: z.literal('a'), n: z.number() }),
    z.object({ kind: z.literal('b'), v: z.boolean() }),
  ]);
  for (const value of [
    { kind: 'a', n: 'bad' },
    { kind: 'b', v: 42 },
  ]) {
    const parsed = schema.safeParse(value);
    if (parsed.success) throw new Error('expected an invalid union');
    logger.failed(parsed.error);
  }
  const [first, second] = output.map((line) => JSON.parse(line));
  expect(first.samples).toEqual(second.samples);
  expect(first.fingerprint).not.toBe(second.fingerprint);
  expect(second.attempts).toBe(1);
  const small = z.bigint().min(2n).safeParse(1n);
  const smaller = z.bigint().min(3n).safeParse(1n);
  if (small.success || smaller.success) throw new Error('expected bigint refusal');
  expect(() => logger.failed(small.error)).not.toThrow();
  logger.failed(smaller.error);
  expect(JSON.parse(output[2] ?? '{}').fingerprint).not.toBe(
    JSON.parse(output[3] ?? '{}').fingerprint,
  );
  expect(output.every((line) => Buffer.byteLength(line) < 2048)).toBe(true);
});
