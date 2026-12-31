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

/**
 * The canonical text of records that were validated and written as they stand. A record is known by its object, so
 * whoever changes one puts a new object in its place and never writes into it.
 */
export type EncodedIndexRecords = WeakMap<IndexState['records'][number], string>;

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

/**
 * The index as `writeState` keeps it, validating and encoding only the records nobody has encoded yet: an index
 * of four megabytes that got one more record took two seconds of a processor to say again what it had said.
 */
export async function encodeObservationIndex(
  state: IndexState,
  encoded: EncodedIndexRecords,
): Promise<string> {
  const fresh = state.records.filter((record) => !encoded.has(record));
  const checked = await parseObservationIndex({ ...state, records: fresh });
  for (const [index, record] of fresh.entries()) {
    encoded.set(record, canonicalJson(checked.records[index]));
    if ((index + 1) % INDEX_BATCH_RECORDS === 0) await setImmediate();
  }
  await assertIndexEncodingBounds(state);
  return inCanonicalOrder(
    { ...checked, records: state.records },
    `[${state.records.map((record) => encoded.get(record)).join(',')}]`,
  );
}

/** Exact canonical object order, with the large records array encoded cooperatively. */
export async function canonicalObservationIndex(state: IndexState): Promise<string> {
  await assertIndexEncodingBounds(state);
  return inCanonicalOrder(state, await canonicalIndexRecords(state.records));
}

function inCanonicalOrder(state: IndexState, records: string): string {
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
