import { precedes } from './backlog-contract-corpus.ts';
import { unquotedHeaderLine } from './backlog-contract-header.ts';
import {
  type JournalEntry,
  unbackedImplementedRows,
} from './backlog-contract-journal.ts';
import type { BacklogStage } from './backlog-reference.ts';
import { REVIEWS_FIELD } from './document-reviews-schema.ts';
import { type DocumentVocabulary, labelWithColon } from './document-vocabulary.ts';
import {
  undeclaredVocabularyHint,
  vocabulariesOfCorpus,
} from './document-vocabulary-declaration.ts';
import { headerFieldEnd } from './header-field-lines.ts';
import { type Participant, participantKeyOf } from './participant-identity.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

/**
 * The parts of a stamp that place things in a header and judge a journal row.
 *
 * `document-stamp.ts` owns the transaction and the clock; this module owns the shape of the
 * header it writes into: where a missing field belongs, where a `participants` journal is and
 * how a row is written, whether a row repeats the last edit, and whether an `implemented` row
 * is backed by the work the body records.
 */

/**
 * Where a field the header does not carry belongs, as an index into the header.
 *
 * After the last field that precedes it in the declared order and is actually
 * present — which is the only anchor that survives a header missing several
 * declared fields, as most of them are. A field the order does not mention has
 * no declared place, so it goes last rather than somewhere invented.
 *
 * `reviews` stands after `requested-by`. The declared order is that of a task, which has no such field,
 * so its place is kept here, where every writer of a header asks.
 */
export function placeField(input: {
  header: readonly string[];
  field: string;
  order: readonly string[];
}): number {
  const order = input.order.flatMap((field) =>
    field === 'requested-by' ? [field, REVIEWS_FIELD] : [field],
  );
  const position = order.indexOf(input.field);
  if (position === -1) return input.header.length;
  const precedes = new Set(order.slice(0, position));
  let after = 0;
  for (let index = 0; index < input.header.length; index += 1) {
    const key = /^([A-Za-z][\w-]*):/.exec(input.header[index] ?? '')?.[1];
    if (key === undefined || !precedes.has(key)) continue;
    /*
     * Past the field's own continuation lines, not just past its key. The
     * anchor is often `participants`, whose rows stand under it, indented or not,
     * and landing between the key and its first row produces a header that no
     * longer parses — a worse outcome than the wrong order this fixes.
     */
    after = headerFieldEnd(input.header, index);
  }
  return after;
}

/**
 * The `participants` journal of a header, opened where the declared order expects it when the
 * header has none: the header with the key in place, the key's index, the index of its last
 * row (the key itself when it has none) and how far its rows are indented.
 */
export function openJournal(input: {
  header: string[];
  fieldOrder: readonly string[];
  /** Whether the parsed header holds `participants` at all, in any form. */
  declared: boolean;
}): { header: string[]; at: number; last: number; indent: string } {
  const { header } = input;
  let at = header.findIndex((line) => line.startsWith('participants:'));
  if (at === -1 && input.declared)
    throw new Error(
      'participants-journal-is-flow-form: the existing journal cannot be appended without reshaping its header',
    );
  /*
   * A document with no journal gets one, in the place the declared order expects.
   *
   * Refusing here was the hole that kept a hand typing the time: the tool could
   * append to an existing journal and not open one, so the FIRST row of every new
   * task — its `authored` entry — was written by hand with a number from memory.
   * Caught three times in one session, the last by 5 minutes on a document that
   * said `created: 16:27` while the clock said 16:22. A rule already forbade it and
   * a mechanism already existed for every other field; what was missing was this
   * case.
   */
  if (at === -1) {
    const place = placeField({ header, field: 'participants', order: input.fieldOrder });
    header.splice(place, 0, 'participants:');
    at = place;
  }
  /*
   * A value on the key's own line is the same refusal as flow form, and it is the
   * one that actually happened: appending block rows under `participants: []`
   * produces a document YAML cannot read at all — a key holding an empty list and
   * then holding entries. Caught by running the tool on a task file it had just
   * been given, which is the only reason it was not shipped.
   */
  const inline = (header[at] ?? '').slice('participants:'.length).trim();
  if (inline.length > 0)
    throw new Error(
      `participants-journal-holds-a-value: the key carries ${inline} on its own line, so block entries ` +
        'cannot be appended under it — write the journal as a block list first.',
    );
  /*
   * Where this journal ends: the first header line that is not part of it. Read
   * rather than assumed, because a `participants` block is followed by other
   * fields as often as by the closing marker.
   */
  let last = at;
  for (let index = at + 1; index < header.length; index += 1) {
    if (/^(?:\s|- )/.test(header[index] ?? '')) last = index;
    else break;
  }
  const indent =
    header
      .slice(at + 1, last + 1)
      .map((line) => /^(\s*)- /.exec(line)?.[1])
      .find((spaces) => spaces !== undefined) ?? '  ';
  if (header.slice(at + 1, last + 1).some((line) => line.trimStart().startsWith('- {')))
    throw new Error(
      'participants-journal-is-flow-form: this writer appends block entries, and reshaping the journal ' +
        'to append to it would change what the document looks like — add the entry by hand.',
    );
  return { header, at, last, indent };
}

/** The block rows of one journal entry, its time read by the caller, as far in as the rows above it. */
export function participantEntry(
  identity: Participant,
  stamp: string,
  indent: string,
): string[] {
  const scalar = (prefix: string, value: string | null) => {
    const quoted = `${prefix}${JSON.stringify(value)}`;
    return unquotedHeaderLine(quoted) ?? quoted;
  };
  return [
    scalar(`${indent}- role: `, identity.role),
    ...Object.entries(identity)
      .filter(([key, value]) => key !== 'role' && key !== 'at' && value !== undefined)
      .map(([key, value]) => scalar(`${indent}  ${key}: `, value)),
    `${indent}  at: ${stamp}`,
  ];
}

/**
 * The same session editing again: every identity field equal, the time aside, and a session known
 * by its permanent id is the same under another name. A public record
 * keeps no address, so it cannot tell two sessions of one model apart and always gets its row;
 * so does an edit that crosses a dated rule, which reads the date of the row.
 */
export function repeatsLastEdit(
  last: JournalEntry | undefined,
  next: Participant,
  at: string,
  thresholds: readonly string[],
): boolean {
  if (last === undefined || next.role !== 'edited' || last.role !== 'edited')
    return false;
  if (!next.address && !next.title && !next.name) return false;
  if (thresholds.some((since) => precedes(last.at, since) && !precedes(at, since)))
    return false;
  return (
    (last.event ?? '') === (next.event ?? '') &&
    last.name === (next.name ?? '') &&
    last.harness === (next.harness ?? '') &&
    last.model === (next.model ?? '') &&
    participantKeyOf(last.address) === participantKeyOf(next.address ?? '') &&
    last.title === (next.title ?? '') &&
    last.project === (next.project ?? '')
  );
}

/**
 * Refuse an `implemented` row the task body does not back, read in the vocabulary the
 * passport declares. A row the rule owes in a repository that declared no vocabulary is
 * refused with the declaration, since the body cannot be read without it.
 */
export function refuseUnbackedImplemented(input: {
  role: string;
  stamp: string;
  stage: BacklogStage | undefined;
  since: string | undefined;
  source: string;
  vocabulary: DocumentVocabulary | null;
}): void {
  const { vocabulary, stage, since } = input;
  if (vocabulary === null) {
    const read =
      input.role === 'implemented' &&
      since !== undefined &&
      !precedes(input.stamp, since) &&
      (stage === 'inbox' || stage === 'planned' || stage === 'done');
    if (read)
      throw new Error(
        `vocabulary-undeclared: ${undeclaredVocabularyHint(vocabulariesOfCorpus([input.source]), PASSPORT_FILE)}`,
      );
    return;
  }
  const owed = unbackedImplementedRows({
    participants: [{ role: input.role, at: input.stamp }],
    stage,
    since,
    text: input.source,
    vocabulary,
  });
  if (owed.length === 0) return;
  throw new Error(
    input.stage === 'done'
      ? `implemented-without-work: the task is in done with no outcome: no closed plan or acceptance box and no \`- ${labelWithColon(vocabulary, 'moved')}\`/\`- ${labelWithColon(vocabulary, 'rejected')}\` line; a change of its text is role=edited`
      : `implemented-without-work: the task is in ${input.stage} with no closed plan box; a change of its text is role=edited`,
  );
}
