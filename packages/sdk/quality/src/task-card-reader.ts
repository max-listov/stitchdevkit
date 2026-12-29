import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readDirentsOrEmpty } from '../../src/fs-presence.ts';
import { backlogFileLocation, outboxDraftLocation } from './backlog-file-location.ts';
import { markdownDirectory, markdownTree } from './backlog-files.ts';
import { BACKLOG_STAGES, type BacklogStage } from './backlog-reference.ts';
import {
  type DocumentVocabulary,
  declaredVocabulary,
  type VocabularyDeclaration,
} from './document-vocabulary.ts';
import { readPassportForCatalog } from './passport.ts';
import { declaredLayout } from './passport-content.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import { createFileMemory, type FileMemory, isThere } from './project/file-memory.ts';
import { resolveBacklogRoots, resolveDocumentationRoots } from './repository-layout.ts';
import {
  DEFAULT_BACKLOG_ROOTS,
  DEFAULT_DOCUMENTATION_ROOTS,
} from './repository-layout-schema.ts';
import { readTaskCard } from './task-card.ts';
import type { TaskCard } from './task-card-schema.ts';

interface ReadTaskCardsOptions {
  /** The stages to read. Without it the answer also holds the tasks that stand outside every stage. */
  readonly stages?: readonly BacklogStage[];
  /** Open only the tasks whose file name passes; the folders are still listed whole. */
  readonly named?: (name: string) => boolean;
  /** Also read the drafts of `outbox/<recipient>/`. */
  readonly outbox?: boolean;
}

export interface TaskCards {
  /** By backlog root, then stage, then name. */
  readonly cards: readonly TaskCard[];
  /** Files that are there and were not read: a link, a special file, a refused read. */
  readonly unreadable: readonly string[];
  /** The backlog roots that were found, relative to the repository. */
  readonly roots: readonly string[];
  /** Why the passport could not be read; the usual layout and no vocabulary were used instead. */
  readonly passportError: string | null;
}

export interface TaskCardReader {
  /** The tasks of the repository at `root`; a card is shared between calls and is not to be changed. */
  read(root: string, options?: ReadTaskCardsOptions): Promise<TaskCards>;
}

interface TaskCardReaderOptions {
  /**
   * The words bodies are read in where a passport declares none (`rules.vocabulary`). Without it the
   * progress of such a repository is `null`: this package does not guess a language from a text.
   */
  readonly vocabulary?: VocabularyDeclaration;
  /** Opens one task file; the file system by default. */
  readonly readText?: (file: string) => Promise<string>;
}

interface Declaration {
  readonly backlogRoots: readonly string[];
  readonly documentationRoots: readonly string[];
  readonly vocabulary: DocumentVocabulary | null;
  readonly error: string | null;
}

const UNDECLARED: Declaration = {
  backlogRoots: DEFAULT_BACKLOG_ROOTS,
  documentationRoots: DEFAULT_DOCUMENTATION_ROOTS,
  vocabulary: null,
  error: null,
};

async function declarationAt(root: string): Promise<Declaration> {
  try {
    const passport = await readPassportForCatalog(root);
    if (passport === null) return UNDECLARED;
    const { backlogRoots, documentationRoots } = declaredLayout(passport);
    const vocabulary = declaredVocabulary(passport.rules?.vocabulary);
    return { backlogRoots, documentationRoots, vocabulary, error: null };
  } catch (error) {
    // tolerates: a passport this release cannot read; its tasks are still tasks, and the reason is in the answer.
    return {
      ...UNDECLARED,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The cards of one directory, all read in one vocabulary. */
interface DirectoryMemory {
  readonly vocabulary: DocumentVocabulary | null;
  readonly cards: FileMemory<TaskCard>;
  files: readonly string[];
}

/** A pattern that matches nothing is a mistake of a declaration for its check and no task for a reader. */
async function rootsOf(
  resolve: typeof resolveBacklogRoots,
  root: string,
  declared: readonly string[],
): Promise<string[]> {
  const found: string[] = [];
  for (const pattern of declared) {
    try {
      found.push(...(await resolve(root, [pattern])).roots);
    } catch {
      // tolerates: `layout` names a shape no directory has; the backlog check reports it.
    }
  }
  return [...new Set(found)];
}

/**
 * Reads the task cards of repositories, and remembers each by the file it was read from: a second
 * pass over unchanged tasks lists the directories, asks `stat` and opens no task. The memory of a
 * directory holds the files that stand in it now, so it follows the backlog and has no limit to
 * outgrow; a reader is made once for the life of a program.
 */
export function createTaskCardReader(
  options: TaskCardReaderOptions = {},
): TaskCardReader {
  const { readText = (file) => readFile(file, 'utf8') } = options;
  const undeclared = declaredVocabulary(options.vocabulary);
  const declarations = createFileMemory<Declaration>();
  const directories = new Map<string, DirectoryMemory>();

  async function read(
    root: string,
    wanted: ReadTaskCardsOptions = {},
  ): Promise<TaskCards> {
    const declaration =
      (await declarations(path.join(root, PASSPORT_FILE), () => declarationAt(root))) ??
      UNDECLARED;
    const vocabulary = declaration.vocabulary ?? undeclared;
    const cards: TaskCard[] = [];
    const unreadable: string[] = [];
    const roots: string[] = [];

    async function take(directory: string, files: readonly string[]): Promise<void> {
      const key = path.join(root, directory);
      let memory = directories.get(key);
      if (memory === undefined || memory.vocabulary !== vocabulary) {
        memory = { vocabulary, cards: createFileMemory(Number.POSITIVE_INFINITY), files };
        directories.set(key, memory);
      }
      const present = new Set(files);
      for (const file of memory.files)
        if (!present.has(file)) memory.cards.forget(path.join(root, file));
      memory.files = files;
      for (const file of files) {
        if (wanted.named?.(path.basename(file)) === false) continue;
        const absolute = path.join(root, file);
        const card = await memory.cards(absolute, async () =>
          readTaskCard({ file, text: await readText(absolute), vocabulary }),
        );
        // A file that moved to another stage after the listing is gone from here, not unread.
        if (card !== null) cards.push(card);
        else if (isThere(absolute)) unreadable.push(file);
      }
    }
    const relative = (absolute: string) => path.relative(root, absolute);

    for (const backlogRoot of await rootsOf(
      resolveBacklogRoots,
      root,
      declaration.backlogRoots,
    )) {
      let found = false;
      for (const stage of BACKLOG_STAGES) {
        if (wanted.stages !== undefined && !wanted.stages.includes(stage)) continue;
        const directory = path.join(backlogRoot, stage);
        const entries = await markdownDirectory(path.join(root, directory));
        if (entries === null) continue;
        found = true;
        unreadable.push(...entries.unreadable.map(relative));
        await take(
          directory,
          entries.files
            .map(relative)
            .filter((file) => backlogFileLocation(file, [backlogRoot]).kind === 'task'),
        );
      }
      if (wanted.stages === undefined) {
        const outside = (await markdownTree(path.join(root, backlogRoot))).files
          .map(relative)
          .filter(
            (file) => backlogFileLocation(file, [backlogRoot]).kind === 'invalid-task',
          );
        found ||= outside.length > 0;
        await take(backlogRoot, outside);
      }
      if (found) roots.push(backlogRoot);
    }
    if (wanted.outbox === true)
      for (const documentationRoot of await rootsOf(
        resolveDocumentationRoots,
        root,
        declaration.documentationRoots,
      )) {
        const outbox = path.join(documentationRoot, 'outbox');
        for (const recipient of await readDirentsOrEmpty(path.join(root, outbox))) {
          if (!recipient.isDirectory()) continue;
          const directory = path.join(outbox, recipient.name);
          const entries = await markdownDirectory(path.join(root, directory));
          unreadable.push(...(entries?.unreadable.map(relative) ?? []));
          await take(
            directory,
            (entries?.files ?? [])
              .map(relative)
              .filter(
                (file) => outboxDraftLocation(file, [documentationRoot])?.isTaskDraft,
              ),
          );
        }
      }
    return { cards, unreadable, roots, passportError: declaration.error };
  }
  return { read };
}
