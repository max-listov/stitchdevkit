import type { z } from 'zod';
import { canonicalDigestPure } from '../../../../src/canonical-digest-pure.ts';
import { ObservationEventInputSchema } from './observation-event-input.ts';
import { ObservationSourceEvidenceSchema } from './observation-source-evidence.ts';
import {
  NodeReleaseObservationEventSchema,
  NodeReleaseSourceEventSchema,
} from './release-contract.ts';

/**
 * How an owner's journal record becomes the event a consumer is given.
 *
 * The record carries the journal's envelope (`schemaVersion`, `cursor`) beside the event; the event
 * does not, and the schema of an event is strict. So the record is never parsed as an event: the
 * envelope is taken off first, and what is left is the event. The exporter, the recovery of
 * retained evidence and `verifyNodeSourceEvidence` all call this one function, so a rule written
 * three times cannot drift in one of them.
 */
export function projectObservationSourceRecord(record: unknown) {
  const envelope = ObservationEventInputSchema.safeParse(record);
  if (!envelope.success) return envelope;
  return NodeReleaseSourceEventSchema.safeParse(envelope.data);
}

export type NodeSourceEvidenceVerdict =
  | { status: 'proved'; sourceDigest: string; projectionDigest: string }
  | { status: 'refused'; field: string; reason: string };

function refused(field: string, reason: string): NodeSourceEvidenceVerdict {
  return { status: 'refused', field, reason };
}

/**
 * The projection as an exporter that did not know a field would have stated it: keys the owner's
 * record never carried are left out, because the schema put them there as defaults. Everything the
 * record does carry is kept, so an altered value still changes the digest.
 */
function withoutUnrecordedKeys(projected: unknown, recorded: unknown): unknown {
  if (Array.isArray(projected) && Array.isArray(recorded))
    return projected.map((item, index) => withoutUnrecordedKeys(item, recorded[index]));
  if (
    typeof projected !== 'object' ||
    projected === null ||
    Array.isArray(projected) ||
    typeof recorded !== 'object' ||
    recorded === null ||
    Array.isArray(recorded)
  )
    return projected;
  return Object.fromEntries(
    Object.entries(projected)
      .filter(([key]) => key in recorded)
      .map(([key, value]) => [
        key,
        withoutUnrecordedKeys(value, Reflect.get(recorded, key)),
      ]),
  );
}

/**
 * The digests a node may have stated for an owner record, which are the digests of the event it
 * projects to: with the keys the schema gives a default, and without the keys the record never
 * carried, as a node of an earlier release stated it. Empty when the record is no event of this
 * contract.
 */
export function statableProjectionDigests(record: unknown): string[] {
  const projected = projectObservationSourceRecord(record);
  const recorded = ObservationEventInputSchema.safeParse(record);
  if (!projected.success || !recorded.success) return [];
  return [
    canonicalDigestPure(projected.data),
    canonicalDigestPure(withoutUnrecordedKeys(projected.data, recorded.data)),
  ];
}

function pathOf(prefix: string, issue: z.core.$ZodIssue | undefined): string {
  const tail = issue?.path.map(String).join('.') ?? '';
  if (prefix === '') return tail === '' ? 'record' : tail;
  return tail === '' ? prefix : `${prefix}.${tail}`;
}

/** The first field, in a fixed order, at which two JSON values differ; null when they are equal. */
function firstDifference(left: unknown, right: unknown, prefix: string): string | null {
  if (
    typeof left === 'object' &&
    left !== null &&
    typeof right === 'object' &&
    right !== null &&
    Array.isArray(left) === Array.isArray(right)
  ) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) {
      const found = firstDifference(
        Reflect.get(left, key),
        Reflect.get(right, key),
        prefix === '' ? key : `${prefix}.${key}`,
      );
      if (found !== null) return found;
    }
    return null;
  }
  return Object.is(left, right) ||
    canonicalDigestPure(left) === canonicalDigestPure(right)
    ? null
    : prefix;
}

/**
 * Whether one record of a `node-release-observation-read` page, asked for with its source evidence,
 * proves the event it delivers: the owner's complete record is intact (its digest and its cursor),
 * projecting it gives the event the page carries, and the digest the page states for that event is
 * the digest of the projection. A refusal names the first field at which the proof did not hold.
 */
export function verifyNodeSourceEvidence(input: unknown): NodeSourceEvidenceVerdict {
  const record = NodeReleaseObservationEventSchema.safeParse(input);
  if (!record.success)
    return refused(
      pathOf('', record.error.issues[0]),
      record.error.issues[0]?.message ?? 'not a page record',
    );
  const evidence = record.data.sourceEvidence;
  if (!evidence)
    return refused('sourceEvidence', 'the record was read without source evidence');
  if (evidence.status !== 'available')
    return refused(
      'sourceEvidence.status',
      `the evidence is ${evidence.status}: ${evidence.reason}`,
    );
  const source = ObservationSourceEvidenceSchema.safeParse(evidence.source);
  if (!source.success)
    return refused(
      pathOf('sourceEvidence.source', source.error.issues[0]),
      source.error.issues[0]?.message ?? 'the owner record does not verify',
    );
  const projected = projectObservationSourceRecord(source.data.record);
  if (!projected.success)
    return refused(
      pathOf('sourceEvidence.source.record', projected.error.issues[0]),
      'the owner record is not an event of this contract',
    );
  /*
   * A node of an earlier release stated the digest of the event it had, before the schema learned a
   * field with a default (`recovery`, `recoveryReasons`). That event is the same record, and its
   * digest is the projection's without the keys the record never carried.
   */
  if (
    !statableProjectionDigests(source.data.record).includes(
      evidence.acceptedProjectionDigest,
    )
  )
    return refused(
      'sourceEvidence.acceptedProjectionDigest',
      'the stated digest is not the digest of the projected owner record',
    );
  const differing = firstDifference(projected.data, record.data.event, 'event');
  if (differing !== null)
    return refused(
      differing,
      'the delivered event differs from the projection of the owner record',
    );
  return {
    status: 'proved',
    sourceDigest: source.data.digest,
    projectionDigest: evidence.acceptedProjectionDigest,
  };
}
