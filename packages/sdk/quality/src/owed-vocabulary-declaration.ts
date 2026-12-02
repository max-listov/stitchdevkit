import path from 'node:path';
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
import { resolveBacklogRoots } from './repository-layout.ts';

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
