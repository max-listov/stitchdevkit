import { z } from 'zod';
import { en } from './locales/en.ts';
import { ru } from './locales/ru.ts';
import { zh } from './locales/zh.ts';

/**
 * The words a task and a journal are marked up with, as data a repository declares.
 *
 * The grammar of a task body is the same in every language: two lists, labelled fields
 * under a tick, lines that move or reject work, and in a journal numbered slices and a
 * final record. What differs is the word each of those is written as. So the readers speak
 * canonical keys (`plan`, `done`, `moved`, `slice`) and take the words from a vocabulary:
 * one of the ready ones shipped as data (`locales/<name>.ts`), or an object of labels the
 * repository declares in `.passport.json` as `rules.vocabulary` for a language of its own.
 *
 * Nothing here guesses a language from text. A repository that reads task bodies says which
 * vocabulary they are written in, and a reader without that statement refuses with the
 * declaration it needs rather than trying the vocabularies it knows.
 */

/** Section, field, outcome and journal labels, by canonical key. */
export const VocabularyLabelKeySchema = z.enum([
  'origin',
  'why',
  'result',
  'plan',
  'acceptance',
  'done',
  'verified',
  'otherwise',
  'rollout',
  'moved',
  'rejected',
  'slice',
  'audit',
  'epochSummary',
  'epochReleases',
]);
export type VocabularyLabelKey = z.infer<typeof VocabularyLabelKeySchema>;
export const VOCABULARY_LABEL_KEYS: readonly VocabularyLabelKey[] =
  VocabularyLabelKeySchema.options;

/** The `##` sections of a task body the readers know. */
export const TaskSectionKeySchema = VocabularyLabelKeySchema.extract([
  'origin',
  'why',
  'result',
  'plan',
  'acceptance',
]);
export type TaskSectionKey = z.infer<typeof TaskSectionKeySchema>;
export const TASK_SECTION_KEYS: readonly TaskSectionKey[] = TaskSectionKeySchema.options;

/** The labelled fields under a box. */
const TaskFieldKeySchema = VocabularyLabelKeySchema.extract([
  'done',
  'verified',
  'otherwise',
  'rollout',
]);
export type TaskFieldKey = z.infer<typeof TaskFieldKeySchema>;
export const TASK_FIELD_KEYS: readonly TaskFieldKey[] = TaskFieldKeySchema.options;

/** The lines that say what became of work without a box. */
const TaskOutcomeKeySchema = VocabularyLabelKeySchema.extract(['moved', 'rejected']);
export type TaskOutcomeKey = z.infer<typeof TaskOutcomeKeySchema>;
export const TASK_OUTCOME_KEYS: readonly TaskOutcomeKey[] = TaskOutcomeKeySchema.options;

/**
 * The labels under an item of the plan of a research (`research-plan.ts`). They are no labels of a task: there the
 * same words stand in the prose of an evidence, and the readers of a task do not know them.
 */
export const RESEARCH_ITEM_KEYS = ['task', 'before', 'after'] as const;
export type ResearchItemKey = (typeof RESEARCH_ITEM_KEYS)[number];

/** The labels of a check in the common list of a batch (`check-list.ts`). They are no labels of a task either. */
export const CHECK_LIST_KEYS = ['from', 'how', 'afterRelease', 'returned'] as const;
export type CheckListKey = (typeof CHECK_LIST_KEYS)[number];

/** One spelling, or several with the one a writer uses first. */
export type VocabularySpellings = string | readonly string[];

/** Labels for epoch journal attribution rows (opening, conducting a slice, closing). */
interface EpochAttributionLabels {
  readonly openedBy: string;
  readonly conductedBy: string;
  readonly closedBy: string;
}

/** Lower-cased words; a star at the end stands for any ending. */
interface OwnerWitnessWords {
  /** What the owner is called besides a name. */
  readonly who: readonly string[];
  /** Seeing, trying and being pleased, and no act only the owner can do. */
  readonly verbs: readonly string[];
  /** The same in forms that in an item tell what the product does: they are read in a wait alone. */
  readonly waited?: readonly string[];
}

/** The labels of a research in a vocabulary that names none. */
const DEFAULT_RESEARCH_ITEM: Readonly<Record<ResearchItemKey, VocabularySpellings>> = {
  task: 'Task',
  before: 'Before',
  after: 'After',
};

/** The labels of a common list in a vocabulary that names none. */
const DEFAULT_CHECK_LIST: Readonly<Record<CheckListKey, VocabularySpellings>> = {
  from: 'From',
  how: 'Check',
  afterRelease: 'After the release',
  returned: 'Returned',
};

const DEFAULT_EPOCH_ATTRIBUTION: EpochAttributionLabels = {
  openedBy: 'opened by',
  conductedBy: 'conducted by',
  closedBy: 'closed by',
};

/** A vocabulary as it is written: a ready locale file, or a declaration in a passport. */
export type VocabularyWords = {
  readonly [K in VocabularyLabelKey]: VocabularySpellings;
} & {
  /** Whole values that say nothing as evidence, compared case-insensitively. */
  readonly placeholders: readonly string[];
  /** Words that never identify a transferred condition in its target task. */
  readonly transferStopWords?: readonly string[];
  /** Phrases, matched at the start of a word, that report a model as unknown. */
  readonly absentModel?: readonly string[];
  /** Localized labels for epoch journal attribution rows. */
  readonly epochAttribution?: EpochAttributionLabels;
  /** The labels under an item of the plan of a research; the English ones unless named. */
  readonly researchItem?: Readonly<Record<ResearchItemKey, VocabularySpellings>>;
  /** The labels of a check in the common list of a batch; the English ones unless named. */
  readonly checkList?: Readonly<Record<CheckListKey, VocabularySpellings>>;
  /** The words by which an item waits for the owner to look instead of for a proof. */
  readonly ownerWitness?: OwnerWitnessWords;
};

/** The vocabularies this package ships, by the name a passport declares them with. */
const ReadyVocabularyNameSchema = z.enum(['en', 'zh', 'ru']);
const READY: Readonly<
  Record<z.infer<typeof ReadyVocabularyNameSchema>, VocabularyWords>
> = { en, zh, ru };

/** The names of the ready vocabularies, in the order a refusal offers them. */
export const READY_VOCABULARY_NAMES: readonly string[] =
  ReadyVocabularyNameSchema.options;

/** A field or outcome label is followed by a colon, so it cannot hold one or a line break. */
const LabelSchema = z
  .string()
  .min(1)
  .refine(
    (label) => label.trim() === label && !/[:：\n]/u.test(label),
    'a label has no surrounding space, colon or line break',
  );
const SpellingsSchema = z.union([LabelSchema, z.array(LabelSchema).min(1)]);
const WordListSchema = z.array(z.string().min(1).regex(/\S/));

/** Spellings of one key, normalized the way every reader compares them. */
function spellingsOf(written: VocabularySpellings): string[] {
  return (typeof written === 'string' ? [written] : [...written]).map((label) =>
    label.normalize('NFC'),
  );
}

/** Labels that two keys of one group would share, which makes a line mean two things. */
function sharedLabels(
  words: VocabularyWords,
  keys: readonly VocabularyLabelKey[],
  fold: (label: string) => string,
): string[] {
  const owner = new Map<string, VocabularyLabelKey>();
  const shared: string[] = [];
  for (const key of keys) {
    for (const label of spellingsOf(words[key]).map(fold)) {
      const first = owner.get(label);
      if (first !== undefined && first !== key) shared.push(label);
      owner.set(label, key);
    }
  }
  return shared;
}

const EpochAttributionSchema = z.strictObject({
  openedBy: LabelSchema,
  conductedBy: LabelSchema,
  closedBy: LabelSchema,
});

/** A vocabulary written in a passport for a language this package does not ship. */
export const DeclaredVocabularySchema = z
  .strictObject({
    origin: SpellingsSchema,
    why: SpellingsSchema,
    result: SpellingsSchema,
    plan: SpellingsSchema,
    acceptance: SpellingsSchema,
    done: SpellingsSchema,
    verified: SpellingsSchema,
    otherwise: SpellingsSchema,
    rollout: SpellingsSchema,
    moved: SpellingsSchema,
    rejected: SpellingsSchema,
    slice: SpellingsSchema,
    audit: SpellingsSchema,
    epochSummary: SpellingsSchema,
    epochReleases: SpellingsSchema,
    placeholders: WordListSchema,
    transferStopWords: WordListSchema.optional(),
    absentModel: WordListSchema.optional(),
    epochAttribution: EpochAttributionSchema.optional(),
    researchItem: z
      .strictObject({
        task: SpellingsSchema,
        before: SpellingsSchema,
        after: SpellingsSchema,
      })
      .optional(),
    checkList: z
      .strictObject({
        from: SpellingsSchema,
        how: SpellingsSchema,
        afterRelease: SpellingsSchema,
        returned: SpellingsSchema,
      })
      .optional(),
    ownerWitness: z
      .strictObject({
        who: WordListSchema,
        verbs: WordListSchema,
        waited: WordListSchema.optional(),
      })
      .optional(),
  })
  .superRefine((words, context) => {
    const groups: [readonly VocabularyLabelKey[], (label: string) => string][] = [
      [TASK_SECTION_KEYS, (label) => label.toLowerCase()],
      [[...TASK_FIELD_KEYS, ...TASK_OUTCOME_KEYS], (label) => label],
      [['slice', 'audit', 'epochSummary', 'epochReleases'], (label) => label],
    ];
    for (const [keys, fold] of groups) {
      for (const label of sharedLabels(words, keys, fold))
        context.addIssue({
          code: 'custom',
          message: `«${label}» is the label of two keys (${keys.join(', ')}); a line written with it would mean both`,
        });
    }
  });

/**
 * What `rules.vocabulary` holds: the name of a ready vocabulary, or the labels of one.
 *
 * It lives under `rules` rather than beside it. A catalog reader on an older release reads
 * `rules` loosely and an unknown top-level key strictly, so a declaration added here keeps the
 * repository in every catalog that has not met it yet.
 */
export const VocabularyDeclarationSchema = z.union([
  ReadyVocabularyNameSchema,
  DeclaredVocabularySchema,
]);
export type VocabularyDeclaration = z.infer<typeof VocabularyDeclarationSchema>;

/** A vocabulary as the readers meet it: normalized spellings, the written one first. */
export interface DocumentVocabulary {
  /** The ready name, or `declared` for labels written in the passport. */
  readonly name: string;
  readonly labels: { readonly [K in VocabularyLabelKey]: readonly string[] };
  /** Normalized, lower-cased whole values that say nothing. */
  readonly placeholders: ReadonlySet<string>;
  readonly transferStopWords: ReadonlySet<string>;
  readonly absentModel: readonly string[];
  readonly epochAttribution: EpochAttributionLabels;
  readonly researchItem: Readonly<Record<ResearchItemKey, readonly string[]>>;
  readonly checkList: Readonly<Record<CheckListKey, readonly string[]>>;
  readonly ownerWitness: Required<OwnerWitnessWords>;
}

function resolve(name: string, words: VocabularyWords): DocumentVocabulary {
  const labels = new Map(
    VOCABULARY_LABEL_KEYS.map((key) => [key, spellingsOf(words[key])]),
  );
  const of = (key: VocabularyLabelKey): readonly string[] => labels.get(key) ?? [];
  const fold = (word: string) => word.normalize('NFC').trim().toLowerCase();
  const research = words.researchItem ?? DEFAULT_RESEARCH_ITEM;
  const list = words.checkList ?? DEFAULT_CHECK_LIST;
  return {
    name,
    labels: {
      origin: of('origin'),
      why: of('why'),
      result: of('result'),
      plan: of('plan'),
      acceptance: of('acceptance'),
      done: of('done'),
      verified: of('verified'),
      otherwise: of('otherwise'),
      rollout: of('rollout'),
      moved: of('moved'),
      rejected: of('rejected'),
      slice: of('slice'),
      audit: of('audit'),
      epochSummary: of('epochSummary'),
      epochReleases: of('epochReleases'),
    },
    placeholders: new Set(words.placeholders.map(fold)),
    transferStopWords: new Set((words.transferStopWords ?? []).map(fold)),
    absentModel: (words.absentModel ?? []).map(fold),
    epochAttribution: words.epochAttribution ?? DEFAULT_EPOCH_ATTRIBUTION,
    researchItem: {
      task: spellingsOf(research.task),
      before: spellingsOf(research.before),
      after: spellingsOf(research.after),
    },
    checkList: {
      from: spellingsOf(list.from),
      how: spellingsOf(list.how),
      afterRelease: spellingsOf(list.afterRelease),
      returned: spellingsOf(list.returned),
    },
    ownerWitness: {
      who: (words.ownerWitness?.who ?? []).map(fold),
      verbs: (words.ownerWitness?.verbs ?? []).map(fold),
      waited: (words.ownerWitness?.waited ?? []).map(fold),
    },
  };
}

const readyResolved = new Map<string, DocumentVocabulary>(
  Object.entries(READY).map(([name, words]) => [name, resolve(name, words)]),
);
const declaredResolved = new WeakMap<object, DocumentVocabulary>();

/**
 * The vocabulary a declaration names or writes out.
 *
 * A name outside the ready ones is refused with the names that exist, the same answer a
 * passport gets when it is read.
 */
export function documentVocabulary(
  declaration: string | VocabularyWords,
): DocumentVocabulary {
  if (typeof declaration === 'string') {
    const ready = readyResolved.get(declaration);
    if (ready === undefined)
      throw new Error(
        `vocabulary-unknown: «${declaration}» is not a ready vocabulary; the ready ones are ${READY_VOCABULARY_NAMES.join(', ')}, or declare an object of labels`,
      );
    return ready;
  }
  const cached = declaredResolved.get(declaration);
  if (cached !== undefined) return cached;
  const parsed = DeclaredVocabularySchema.parse(declaration);
  const resolved = resolve('declared', parsed);
  declaredResolved.set(declaration, resolved);
  return resolved;
}

/** Every ready vocabulary, for a reader that must judge text no repository declared for. */
export function readyVocabularies(): readonly DocumentVocabulary[] {
  return READY_VOCABULARY_NAMES.map((name) => documentVocabulary(name));
}

/** The spelling a writer uses for a key: what a hint quotes and a template writes. */
export function writtenLabel(
  vocabulary: DocumentVocabulary,
  key: VocabularyLabelKey,
): string {
  return vocabulary.labels[key][0] ?? key;
}

/** A label quoted in a hint as the line it starts (`Done:`), in the spelling the vocabulary writes. */
export function labelWithColon(
  vocabulary: DocumentVocabulary,
  key: VocabularyLabelKey,
): string {
  return `${writtenLabel(vocabulary, key)}:`;
}

/** The key a `##` heading names in this vocabulary, compared normalized and case-insensitively. */
export function sectionKeyOf(
  vocabulary: DocumentVocabulary,
  heading: string,
): TaskSectionKey | null {
  const folded = heading.normalize('NFC').trim().toLowerCase();
  return (
    TASK_SECTION_KEYS.find((key) =>
      vocabulary.labels[key].some((label) => label.toLowerCase() === folded),
    ) ?? null
  );
}

/** The key a written label stands for among `keys`, compared exactly after normalization. */
export function labelKeyOf<K extends VocabularyLabelKey>(
  vocabulary: DocumentVocabulary,
  keys: readonly K[],
  written: string,
): K | null {
  const normalized = written.normalize('NFC');
  return keys.find((key) => vocabulary.labels[key].includes(normalized)) ?? null;
}

/** A regular expression alternative of every spelling of `keys`, longest first. */
export function labelPattern(
  vocabulary: DocumentVocabulary,
  keys: readonly VocabularyLabelKey[],
): string {
  return spellingPattern(keys.flatMap((key) => vocabulary.labels[key]));
}

/** The same of spellings somebody has at hand. */
export function spellingPattern(spellings: readonly string[]): string {
  return [...spellings]
    .sort((left, right) => right.length - left.length)
    .map((label) => label.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'))
    .join('|');
}

/**
 * The colon after a label: ASCII, or the full-width one CJK text is typed with, with at
 * most one narrow or ordinary space before it, as French typography writes it.
 */
export const LABEL_COLON = '[ \\u00A0\\u202F]?[:：]';

/** The passport line that declares a ready vocabulary, quoted in every refusal that owes it. */
export function vocabularyDeclarationLine(name: string): string {
  return `"rules": { "vocabulary": "${name}" }`;
}

/** The vocabulary a repository declared, or `null` when it declared none and nothing can be read. */
export function declaredVocabulary(
  declaration: string | VocabularyWords | undefined,
): DocumentVocabulary | null {
  return declaration === undefined ? null : documentVocabulary(declaration);
}
