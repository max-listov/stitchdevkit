import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DocumentVocabulary } from '../quality/src/document-vocabulary.ts';
import { type EpochJournal, parseEpochJournal } from './epoch-journal.ts';

/**
 * The journal files of a directory, README and `_`-prefixed templates excluded, in name order;
 * a directory that cannot be listed is refused by name, never read as empty.
 */
export async function epochJournalNames(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (cause) {
    throw new Error(`The epoch journal directory ${dir} cannot be read`, { cause });
  }
  return entries
    .filter(
      (name) => name.endsWith('.md') && name !== 'README.md' && !name.startsWith('_'),
    )
    .sort();
}

/** Every journal in a directory, README and `_`-prefixed templates excluded, read in `vocabulary`. */
export async function readEpochJournals(
  dir: string,
  vocabulary: DocumentVocabulary,
): Promise<EpochJournal[]> {
  const names = await epochJournalNames(dir);
  return Promise.all(
    names.map(async (name) => {
      try {
        return parseEpochJournal(
          await readFile(join(dir, name), 'utf8'),
          name,
          vocabulary,
        );
      } catch (cause) {
        throw new Error(`The epoch journal ${join(dir, name)} cannot be read`, { cause });
      }
    }),
  );
}
