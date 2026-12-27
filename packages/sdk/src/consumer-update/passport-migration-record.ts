import { z } from 'zod';
import { vocabularyDeclarationLine } from '../../quality/src/document-vocabulary.ts';
import { PASSPORT_FILE } from '../../quality/src/passport-schema.ts';

/*
 * What an update does to the project's passport, as the plan, the result and every verdict read
 * it. The planning that decides it lives in `plan-passport.ts`; this module holds only the record
 * and its words, so the result schema does not carry the readers of a backlog with it.
 */

/**
 * What the project's passport declares, the suite being installed refuses and the update can
 * remove by itself, because removing it is the whole migration. Rewritten under `--align`, like a
 * manifest value that disagrees with the suite's pins; otherwise reported, and an apply refuses
 * before it writes anything.
 */
export const ConsumerPassportMigrationSchema = z.strictObject({
  file: z.literal(PASSPORT_FILE),
  /** What the suite refuses: a key as a path inside the passport, or an entry of one by its field. */
  removed: z.array(z.string().min(1)).min(1),
  applied: z.boolean(),
  /** Why it goes, in the suite's own words, which also say what to run after. */
  note: z.string().min(1),
});
export type ConsumerPassportMigration = z.infer<typeof ConsumerPassportMigrationSchema>;

/**
 * The `rules.vocabulary` the suite being installed reads task bodies or epoch journals in and the
 * project's passport does not declare. A passport could not declare it before: a suite without
 * the key refuses it. When every label of what is read belongs to one ready vocabulary the update
 * declares it, under `--align` like a removed key; otherwise it writes nothing and says what to
 * declare once the suite is in.
 */
export const ConsumerVocabularyDeclarationSchema = z.strictObject({
  file: z.literal(PASSPORT_FILE),
  declared: z.literal('rules.vocabulary'),
  /** What the suite reads in the vocabulary. */
  readers: z.array(z.enum(['task-bodies', 'epoch-journals'])).min(1),
  /** The one ready vocabulary every label belongs to; null when they belong to several or none. */
  vocabulary: z.string().min(1).nullable(),
  /** Whether the passport takes the declaration by insertion alone, which is what the update writes. */
  editable: z.boolean(),
  /** The ready vocabularies of the suite being installed, offered when none is decided. */
  ready: z.array(z.string().min(1)).min(1),
  applied: z.boolean(),
});
export type ConsumerVocabularyDeclaration = z.infer<
  typeof ConsumerVocabularyDeclarationSchema
>;

const READERS: Record<ConsumerVocabularyDeclaration['readers'][number], string> = {
  'task-bodies': 'task bodies',
  'epoch-journals': 'epoch journals',
};

/**
 * What the update did or would do about the vocabulary the suite requires, in one sentence: the
 * preview, the verdict and the update's own report say the same.
 */
export function vocabularyDeclarationNotice(
  declaration: ConsumerVocabularyDeclaration,
): string {
  const { file, vocabulary } = declaration;
  const subject = declaration.readers.map((reader) => READERS[reader]).join(' and ');
  if (vocabulary !== null && declaration.applied)
    return `${file}: rules.vocabulary "${vocabulary}" declared, which the suite requires to read ${subject} and which owns every label they carry`;
  const owed = `${file} declares no rules.vocabulary, which the suite requires to read ${subject}`;
  if (vocabulary !== null && declaration.editable)
    return `${owed}; every label they carry belongs to the ready vocabulary "${vocabulary}", and an update without --align will not apply without it: add --align to the same command to have ${vocabularyDeclarationLine(vocabulary)} written`;
  if (vocabulary !== null)
    return `${owed}; every label they carry belongs to the ready vocabulary "${vocabulary}", and the passport does not take the line by insertion: declare ${vocabularyDeclarationLine(vocabulary)} in ${file} once the update is in`;
  const command = declaration.readers.includes('task-bodies')
    ? ', or write every label in one of them and run `devkit quality backlog --write`'
    : '';
  return `${owed}, and their labels belong to no single ready vocabulary, so the update declares none: once it is in, declare ${declaration.ready.map(vocabularyDeclarationLine).join(' or ')} in ${file}, or an object of labels${command}`;
}

/** What an apply without `--align` says before it writes anything, when the passport still holds them. */
export function passportMigrationRefusal(migration: ConsumerPassportMigration): string {
  return `${migration.file} declares ${migration.removed.join(', ')}, which the suite this update installs refuses, and removing that is the whole migration: add --align to the same command to have it removed. Nothing was applied`;
}
