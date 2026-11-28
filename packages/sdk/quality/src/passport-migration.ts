import { existsSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../../src/canonical-json.ts';
import { readTextOrNull, statOrNull } from '../../src/fs-presence.ts';
import { readTasks } from './backlog-contract-corpus.ts';
import { BacklogContractInputSchema } from './backlog-contract-schema.ts';
import { readsTaskBodies } from './backlog-vocabulary-lane.ts';
import {
  owningVocabulary,
  passportDeclaringVocabulary,
  vocabulariesOfCorpus,
} from './document-vocabulary-declaration.ts';
import { DEFAULT_EPOCHS_DIRECTORY } from './epoch-conformance.ts';
import { epochJournalTexts } from './epoch-vocabulary.ts';
import { parsePassport } from './passport.ts';
import { backlogSettingsFromPassport } from './passport-content.ts';
import { PASSPORT_FILE, RENAMED_PASSPORT_FILES } from './passport-schema.ts';
import { resolveBacklogRoots } from './repository-layout.ts';

/**
 * Renaming a document in around forty repositories, once each, by command.
 *
 * The passport changed its name and nothing else, so the migration is a rename —
 * and a rename is exactly the kind of work that is done forty times by hand, on
 * three machines, until one of them keeps the old name for a month because nobody
 * remembered it existed. The command exists so the refusal a stale repository gets
 * can name the thing that fixes it.
 *
 * It renames rather than copies: a rename inside one directory is atomic and moves
 * the bytes and the mode across without touching either, which is the whole of what
 * is being claimed. The digest is taken on both sides anyway, because "the content
 * did not change" is the promise being made to whoever runs this on a document they
 * cannot re-derive, and a promise that costs one hash is not left to the filesystem's
 * reputation.
 *
 * What it will not do is decide. Both names present is a repository somebody has
 * already half-migrated, or two documents that disagree; either way the answer is a
 * person, and a command that picked one would be picking which half of a product's
 * passport survives. Git is left alone for the same reason: staging is the owner's,
 * and a rename shows up in `git status` for them to commit with everything else.
 */
type PassportMigration =
  | {
      status: 'migrated';
      root: string;
      from: string;
      to: string;
      /** sha256 of the bytes, taken before the rename and read back after it. */
      digest: string;
    }
  | { status: 'already-migrated'; root: string; to: string }
  | { status: 'no-passport'; root: string };

export class PassportMigrationRefusal extends Error {}

const digestOf = (file: string): string => sha256Hex(readFileSync(file));

/**
 * The legacy names present in a checkout, in the order they are declared.
 *
 * Plural because the list is: a repository can carry more than one old name, and a
 * command that reported only the first would migrate one and leave the refusal in
 * place with no hint that it had.
 */
function renamedPassportsPresent(root: string): readonly string[] {
  return RENAMED_PASSPORT_FILES.filter((name) => existsSync(path.join(root, name)));
}

export function migratePassport(input: {
  root: string;
  write: boolean;
}): PassportMigration {
  const root = path.resolve(input.root);
  const target = path.join(root, PASSPORT_FILE);
  const legacy = renamedPassportsPresent(root);
  const targetPresent = existsSync(target);

  if (targetPresent && legacy.length > 0)
    throw new PassportMigrationRefusal(
      [
        `${root} carries both ${PASSPORT_FILE} and ${legacy.join(' and ')}.`,
        'Which one the product states itself with is not a guess this command may make: compare them, keep one, delete the other.',
      ].join('\n'),
    );
  if (targetPresent) return { status: 'already-migrated', root, to: PASSPORT_FILE };
  const [from] = legacy;
  if (from === undefined) return { status: 'no-passport', root };

  const source = path.join(root, from);
  const digest = digestOf(source);
  if (!input.write) return { status: 'migrated', root, from, to: PASSPORT_FILE, digest };

  renameSync(source, target);
  const after = digestOf(target);
  if (after !== digest)
    throw new PassportMigrationRefusal(
      `${root}: ${from} was ${digest} and ${PASSPORT_FILE} is ${after}; the rename did not carry the content across`,
    );
  /*
   * Read back, so the command answers "the passport is readable" rather than "a
   * file was moved". Parsed rather than fully read: whether the declared key
   * matches the checkout's origin is a different question with its own refusal,
   * and a mismatch there is not this rename failing.
   */
  parsePassport({ text: readFileSync(target, 'utf8'), root });
  return { status: 'migrated', root, from, to: PASSPORT_FILE, digest };
}

/** One line per repository, for a command run over a fleet's checkouts. */
export function describePassportMigration(
  migration: PassportMigration,
  write: boolean,
): string {
  switch (migration.status) {
    case 'migrated':
      return write
        ? `${migration.root}: ${migration.from} -> ${migration.to}, content unchanged (sha256 ${migration.digest.slice(0, 12)}), passport readable`
        : `${migration.root}: would rename ${migration.from} -> ${migration.to} (sha256 ${migration.digest.slice(0, 12)}); pass --migrate to do it`;
    case 'already-migrated':
      return `${migration.root}: already states itself in ${migration.to}`;
    case 'no-passport':
      return `${migration.root}: no passport and no name it replaces`;
  }
}

/** What a repository reads in the vocabulary its passport declares. */
export type VocabularyReader = 'task-bodies' | 'epoch-journals';

/**
 * The `rules.vocabulary` declaration a passport owes, decided the way `backlog --write` decides it.
 *
 * `vocabulary` is the one ready vocabulary every label of the corpus belongs to, or `null` when
 * the labels belong to several or to none; `contents` is the passport text declaring it, or `null`
 * when nothing is decided or the text cannot be changed by insertion alone.
 */
export interface OwedVocabularyDeclaration {
  readonly readers: readonly VocabularyReader[];
  readonly vocabulary: string | null;
  readonly contents: string | null;
}

/**
 * The declaration `text` owes the suite that reads it, or `null` when it owes none.
 *
 * A repository whose rules read task bodies (`taskBodySince`, `taskEvidenceSince`,
 * `implementedRoleSince`) and keeps tasks, or which keeps epoch journals, has them read in the
 * vocabulary its passport declares, and a passport written for a suite that had no such key
 * declares none. The labels of what is read decide it: the task bodies and the journals together,
 * because one declaration serves both. Settings the backlog check itself refuses decide nothing
 * here: that check says so in its own words.
 */
export async function owedVocabularyDeclaration(input: {
  root: string;
  text: string;
}): Promise<OwedVocabularyDeclaration | null> {
  const passport = parsePassport({ text: input.text, root: input.root });
  if (passport.rules?.vocabulary !== undefined) return null;
  const settings = BacklogContractInputSchema.safeParse({
    root: input.root,
    ...backlogSettingsFromPassport(passport),
  });
  const tasks =
    settings.success && readsTaskBodies(settings.data)
      ? await taskTexts(input.root, settings.data.backlogRoots)
      : [];
  const epochs = path.join(input.root, DEFAULT_EPOCHS_DIRECTORY);
  const journals = (await statOrNull(epochs))?.isDirectory()
    ? await epochJournalTexts(epochs)
    : [];
  const readers: VocabularyReader[] = [];
  if (tasks.length > 0) readers.push('task-bodies');
  if (journals.length > 0) readers.push('epoch-journals');
  if (readers.length === 0) return null;
  const vocabulary = owningVocabulary(vocabulariesOfCorpus([...tasks, ...journals]));
  return {
    readers,
    vocabulary,
    contents:
      vocabulary === null ? null : passportDeclaringVocabulary(input.text, vocabulary),
  };
}

/** The text of every task the backlog check reads, in each stage it sits in. */
async function taskTexts(root: string, declared: readonly string[]): Promise<string[]> {
  const { roots } = await resolveBacklogRoots(root, declared);
  const texts: string[] = [];
  for (const [name, stages] of await readTasks(root, roots))
    for (const backlogRoot of roots)
      for (const stage of stages) {
        const text = await readTextOrNull(path.join(root, backlogRoot, stage, name));
        if (text !== null) texts.push(text);
      }
  return texts;
}
