import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import {
  IndexRecordSchema,
  type IndexState,
  IndexStateSchema,
} from '../observation/release-state-schema.ts';
import { assertIndexEncodingBounds, boundedIndexBytes } from './index-budget.ts';

// A retained production index measured 315–564 ms for one synchronous schema
// pass; concurrent readers then blocked the resident loop for over a second.
// Records remain independently validated by the same canonical schema, while
// each batch yields to sockets and the stop signal before reading the next.
const INDEX_BATCH_RECORDS = 16;
const EnvelopeSchema = IndexStateSchema.omit({ records: true }).extend({
  records: z.array(z.unknown()),
});

export async function parseObservationIndex(candidate: unknown): Promise<IndexState> {
  const envelope = EnvelopeSchema.safeParse(candidate);
  if (!envelope.success) throw envelope.error;
  const records: IndexState['records'] = [];
  const issues: z.core.$ZodIssue[] = [];
  for (const [index, record] of envelope.data.records.entries()) {
    const parsed = IndexRecordSchema.safeParse(record);
    if (parsed.success) records.push(parsed.data);
    else
      for (const issue of parsed.error.issues)
        issues.push({ ...issue, path: ['records', index, ...issue.path] });
    if ((index + 1) % INDEX_BATCH_RECORDS === 0) await setImmediate();
  }
  if (issues.length) throw new z.ZodError(issues);
  return { ...envelope.data, records };
}

/** Canonical record bytes in the same order as canonicalJson(records). */
export async function canonicalIndexRecords(
  records: IndexState['records'],
): Promise<string> {
  const encoded: string[] = [];
  for (const [index, record] of records.entries()) {
    encoded.push(canonicalJson(record));
    if ((index + 1) % INDEX_BATCH_RECORDS === 0) await setImmediate();
  }
  return `[${encoded.join(',')}]`;
}

/** Exact canonical object order, with the large records array encoded cooperatively. */
export async function canonicalObservationIndex(state: IndexState): Promise<string> {
  await assertIndexEncodingBounds(state);
  const records = await canonicalIndexRecords(state.records);
  const fields: string[] = [];
  const values = z.record(z.string(), z.unknown()).parse(state);
  for (const key of Object.keys(values).sort()) {
    const value = values[key];
    if (value !== undefined)
      fields.push(
        `${JSON.stringify(key)}:${key === 'records' ? records : canonicalJson(value)}`,
      );
  }
  return boundedIndexBytes(`{${fields.join(',')}}`);
}
