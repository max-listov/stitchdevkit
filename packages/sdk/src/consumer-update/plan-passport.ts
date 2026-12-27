import path from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { READY_VOCABULARY_NAMES } from '../../quality/src/document-vocabulary.ts';
import { owedVocabularyDeclaration } from '../../quality/src/owed-vocabulary-declaration.ts';
import { parsePassport } from '../../quality/src/passport.ts';
import {
  PASSPORT_FILE,
  retiredFieldOrderMigration,
} from '../../quality/src/passport-schema.ts';
import { withoutSuiteCopies } from '../../quality/src/passport-suite-copies.ts';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import {
  type ConsumerPassportMigration,
  ConsumerPassportMigrationSchema,
  type ConsumerVocabularyDeclaration,
  ConsumerVocabularyDeclarationSchema,
  passportMigrationRefusal,
  vocabularyDeclarationNotice,
} from './passport-migration-record.ts';

const SUITE_COPIES_NOTE =
  'the suite says it for every repository; run `devkit quality backlog` for the tasks whose title or description has to be written';
const EDIT = { formattingOptions: { insertSpaces: true, tabSize: 2 } };

function withoutRetiredOrder(text: string): string {
  const removed = applyEdits(
    text,
    modify(text, ['rules', 'fieldOrder'], undefined, EDIT),
  );
  const rules: unknown = Reflect.get(parse(removed) ?? {}, 'rules');
  return typeof rules === 'object' && rules !== null && Object.keys(rules).length === 0
    ? applyEdits(removed, modify(removed, ['rules'], undefined, EDIT))
    : removed;
}

/**
 * The project's passport read by the suite this update installs, before anything is written.
 *
 * An update used to apply the suite and only then run its quality plugins, which read the
 * passport: one that declared a key the new suite had removed failed there, after the suite was
 * in, and the verdict said a command exited 1 without saying why. The reading the follow-through
 * would have made is made here instead. A refusal whose migration is deleting the key is settled
 * (`--align`) or reported; any other refusal stops the update with the suite's own words.
 *
 * The same reading asks what the suite requires the passport to declare. A vocabulary owed and
 * owned by every label is declared in the same transaction (`--align`); one the labels do not
 * decide is reported, and the update goes on without it, since no passport could have declared
 * it to the suite being replaced.
 */
export async function planPassportMigration(input: {
  consumerRoot: string;
  packageContents: Map<string, string>;
  apply: boolean;
}): Promise<{
  passport: ConsumerPassportMigration | null;
  vocabulary: ConsumerVocabularyDeclaration | null;
}> {
  const file = path.join(input.consumerRoot, PASSPORT_FILE);
  const text = await readBoundedRegularFileOrNull(file, 1_048_576);
  if (text === null) return { passport: null, vocabulary: null };
  const passport = removedPassportKeys({ ...input, file, text });
  const owed = await owedVocabularyDeclaration({
    root: input.consumerRoot,
    text: passport.text,
  });
  if (owed === null) return { passport: passport.migration, vocabulary: null };
  const written = input.apply ? owed.contents : null;
  if (written !== null) input.packageContents.set(file, written);
  return {
    passport: passport.migration,
    vocabulary: ConsumerVocabularyDeclarationSchema.parse({
      file: PASSPORT_FILE,
      declared: 'rules.vocabulary',
      readers: owed.readers,
      vocabulary: owed.vocabulary,
      editable: owed.contents !== null,
      ready: READY_VOCABULARY_NAMES,
      applied: written !== null,
    }),
  };
}

/** What a refused passport only needs deleting, and the text it is read as after. */
function removedPassportKeys(input: {
  consumerRoot: string;
  packageContents: Map<string, string>;
  apply: boolean;
  file: string;
  text: string;
}): { migration: ConsumerPassportMigration | null; text: string } {
  const { file, text } = input;
  const read = (candidate: string) => {
    try {
      parsePassport({ text: candidate, root: input.consumerRoot });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const refusal = read(text);
  if (refusal === null) return { migration: null, text };
  const copies = withoutSuiteCopies(text);
  const own = copies?.text ?? text;
  const order = retiredFieldOrderMigration(parse(own));
  const candidate = order === null ? own : withoutRetiredOrder(own);
  const removed = [
    ...(copies?.removed ?? []),
    ...(order === null ? [] : ['rules.fieldOrder']),
  ];
  if (
    removed.length === 0 ||
    (order !== null && order.owed.length > 0) ||
    read(candidate) !== null
  )
    throw new Error(
      `the suite this update installs refuses the project's ${PASSPORT_FILE}, which its quality checks read: ${refusal}. Nothing was applied; fix the passport and run the update again`,
    );
  if (input.apply) input.packageContents.set(file, candidate);
  return {
    migration: ConsumerPassportMigrationSchema.parse({
      file: PASSPORT_FILE,
      removed,
      applied: input.apply,
      note: [
        ...(copies === null ? [] : [SUITE_COPIES_NOTE]),
        ...(order === null ? [] : [order.note]),
      ].join('; '),
    }),
    text: candidate,
  };
}

/**
 * An apply without `--align` refuses before it writes anything while the passport still holds the
 * key, or still lacks a vocabulary the update would declare.
 */
export function assertPassportMigrated(plan: {
  passport: ConsumerPassportMigration | null;
  vocabulary: ConsumerVocabularyDeclaration | null;
}): void {
  if (plan.passport && !plan.passport.applied)
    throw new Error(passportMigrationRefusal(plan.passport));
  const { vocabulary } = plan;
  if (
    vocabulary !== null &&
    vocabulary.vocabulary !== null &&
    vocabulary.editable &&
    !vocabulary.applied
  )
    throw new Error(`${vocabularyDeclarationNotice(vocabulary)}. Nothing was applied`);
}
