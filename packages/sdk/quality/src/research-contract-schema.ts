import { z } from 'zod';

/**
 * What kind of document a research file is, declared by the document.
 *
 * `research/` was a folder without a lifecycle. A task has a stage directory and a
 * declared header; a research document had `type: research` and `status: active`,
 * which almost every one of them carried — measured in one corpus: 87 of 127. A
 * status that is the same for nearly every document distinguishes nothing, so
 * learning what a document concluded meant opening it and reading to the end, and
 * closing one was impossible because there was nothing to close.
 *
 * The kinds are separated by what a reader has to do with them rather than by
 * subject: a reading of somebody else's source, a question someone went after, a
 * measurement with a procedure, a state of something at a moment, and a batch of
 * links that arrived together. They owe different fields, which is the whole reason
 * the vocabulary is closed — an open one would make every rule below advisory.
 */
export const ResearchKindSchema = z.enum([
  'source',
  'question',
  'measurement',
  'snapshot',
  'batch',
]);
export type ResearchKind = z.infer<typeof ResearchKindSchema>;

/**
 * The three states of a research document, and `active` is not one of them.
 *
 * `open` is being worked on, `concluded` reached something, `outdated` was overtaken.
 * `active` is refused by name rather than quietly accepted: it is the value the whole
 * corpus already carries, so accepting it would leave the form exactly as unreadable
 * as it was while looking declared.
 */
export const ResearchStatusSchema = z.enum(['open', 'concluded', 'outdated']);
export type ResearchStatus = z.infer<typeof ResearchStatusSchema>;

/** What a reader is meant to take from the document. */
export const ResearchTakeSchema = z.enum(['code', 'patterns', 'ideas', 'none']);
export type ResearchTake = z.infer<typeof ResearchTakeSchema>;

/**
 * The header fields a research document may carry, in the order they answer in.
 *
 * Declared here so a repository gets one form from the suite instead of writing its
 * own: two repositories declaring the same fields separately is two forms as of the
 * first edit, which is the drift the suite default exists to prevent. The order is
 * part of the declaration for the same reason the task header's is — a reader
 * comparing two documents by eye should not have to hunt.
 */
export const RESEARCH_HEADER_FIELDS: readonly string[] = [
  'title',
  'description',
  'type',
  'kind',
  'status',
  'question',
  'verdict',
  'take',
  'feeds',
  'valid-until',
  'superseded-by',
  'source-url',
  'source-form',
  'local-copy',
  'license',
  'name',
  'batch',
  'created',
  'updated',
];

/**
 * What each kind owes beyond the fields every document owes.
 *
 * `question` is owed by everything except a batch, because a batch of links that
 * arrived together answers nothing by itself — demanding a question there would buy
 * one invented sentence per document. A source names where it came from, and a
 * snapshot names the date after which it is no longer current; without that date a
 * snapshot is indistinguishable from a claim about the present, forever.
 */
export const RESEARCH_REQUIRED_BY_KIND: Readonly<
  Record<ResearchKind, readonly string[]>
> = {
  source: ['question', 'source-url'],
  question: ['question'],
  measurement: ['question'],
  snapshot: ['question', 'valid-until'],
  batch: [],
};

/** What a concluded document owes, whatever kind it is. */
export const RESEARCH_REQUIRED_WHEN_CONCLUDED: readonly string[] = ['verdict'];

export const ResearchFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  field: z.string().min(1),
  reason: z.string().min(1),
  hint: z.string().min(1),
});
export type ResearchFinding = z.infer<typeof ResearchFindingSchema>;

/**
 * One document's reading: what is wrong, and which of the three answers it is.
 *
 * `marked` says the document speaks the declared vocabulary at all. An unmarked one
 * is not a finding — the corpus predates the form, and flagging it would redden a
 * repository for its own history on the day it adopts the rule. It is counted
 * instead, because a rule that neither flags nor counts is one nobody can see the
 * size of.
 *
 * `expired` is the third answer and the one a status field cannot give: a snapshot
 * past its `valid-until` is not wrong, it is simply no longer about the present. It
 * reads as outdated without anybody editing it.
 */
export type ResearchInspection = {
  readonly file: string;
  readonly kind: ResearchKind | null;
  readonly status: ResearchStatus | null;
  readonly marked: boolean;
  readonly expired: boolean;
  readonly findings: readonly ResearchFinding[];
};

export type ResearchContractReport = {
  readonly findings: readonly ResearchFinding[];
  /** How many research documents the rules actually read. */
  readonly examined: number;
  /**
   * The documents that predate the form, named rather than counted only.
   *
   * The acceptance this satisfies asked for a threshold or a count; it is both,
   * because a threshold alone makes a historical corpus invisible and a count alone
   * makes today's work optional.
   */
  readonly unmarked: readonly string[];
  /** Snapshots whose `valid-until` has passed, which read as outdated as they are. */
  readonly expired: readonly string[];
  /** The boundary the rules apply from, or `null` when they apply to everything. */
  readonly since: string | null;
};
