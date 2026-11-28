import { expect, test } from 'bun:test';
import { instantOf, precedes } from '../src/backlog-contract-corpus.ts';
import { isDocumentTime, stampInstant } from '../src/document-time.ts';
import { RuleSinceSchema } from '../src/passport-rules-schema.ts';

test.each([
  '2026-02-30',
  '2026-13-01',
  '2026-11-04 99:99 +07:00',
  '2026-11-04 24:00 +07:00',
  '2026-11-04 18:00 +99:00',
  'missing',
])('invalid document time %s is not a threshold or a historical exemption', (value) => {
  expect(isDocumentTime(value)).toBe(false);
  expect(RuleSinceSchema.safeParse(value).success).toBe(false);
  expect(Number.isNaN(instantOf(value))).toBe(true);
  expect(precedes(value, '2026-11-04 18:00 +07:00')).toBe(false);
  expect(precedes('2026-11-03', value)).toBe(false);
});

test('calendar days and exact instants preserve the inclusive cutoff and offset semantics', () => {
  expect(isDocumentTime('2024-02-29')).toBe(true);
  expect(isDocumentTime('2026-02-29')).toBe(false);
  expect(precedes('2026-11-03', '2026-11-04 18:00 +07:00')).toBe(true);
  expect(precedes('2026-11-04', '2026-11-04 18:00 +07:00')).toBe(false);
  expect(precedes('2026-11-04 17:59 +07:00', '2026-11-04 18:00 +07:00')).toBe(true);
  expect(precedes('2026-11-04 11:00 +00:00', '2026-11-04 18:00 +07:00')).toBe(false);
  expect(stampInstant('2026-11-04 18:00 +0700')).toBe(
    stampInstant('2026-11-04 11:00 +00:00'),
  );
});
