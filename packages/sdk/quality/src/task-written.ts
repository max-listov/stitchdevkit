import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import {
  type CarriedItem,
  type HowToCheck,
  itemBlock,
  parseHow,
  withCarriedItems,
  writtenRunName,
} from './check-list.ts';
import { publishDocument, withDocumentLock } from './document-lock.ts';
import { documentPassportAt } from './document-passport.ts';
import { resolveDocumentStampZone } from './document-stamp-zone.ts';
import { type DocumentVocabulary, declaredVocabulary } from './document-vocabulary.ts';
import type { TaskCheck } from './task-check.ts';
import { documentSecond } from './task-check-write.ts';
import { TaskUsageError } from './task-cli-arguments.ts';
import type { FoundTask } from './task-find.ts';
import {
  changeTask,
  type TaskChanged,
  type TaskWriter,
  vocabularyOf,
} from './task-move.ts';
import { TaskNotFinishedError } from './task-open-work.ts';
import { type NamedTaskItem, namedTaskItems, taskItemOf } from './task-text.ts';

/*
 * A task closed when its code is written. What is still to be checked goes word for word into the common list of
 * the batch, no box is ticked, and the task leaves for `done`. Both files change, or neither.
 */

export interface AskedWritten {
  /** The items with what proves each, in the order they were given. */
  readonly pairs: readonly { readonly item: string; readonly how: string }[];
  /** What proves every other open item: one run, or these parts of it. */
  readonly rest: {
    readonly run: string;
    readonly parts: readonly string[] | undefined;
  } | null;
}

const lined = (items: readonly NamedTaskItem[]): string =>
  items.map(({ id, text }) => `  ${id} ${text}`).join('\n');

function howOf(asked: string): HowToCheck {
  const how = parseHow(asked);
  if (how === null) throw new TaskUsageError('what proves an item is not empty');
  return how;
}

const byRuns = (checks: readonly TaskCheck[]): HowToCheck => ({
  text: checks.map((check) => `\`${writtenRunName(check)}\``).join(', '),
  isAfterRelease: false,
});

interface Carried {
  readonly items: readonly CarriedItem[];
  readonly ids: readonly string[];
}

/** What of the task goes into the list, or the refusal that names what is missing. */
function carriedFrom(
  { card }: FoundTask,
  source: string,
  asked: AskedWritten,
  known: { vocabulary: DocumentVocabulary; session: string | null; now: string },
): Carried {
  const items = namedTaskItems(source, known.vocabulary);
  const open = items.filter(({ state }) => state === 'open');
  const unwritten = open.filter(({ section }) => section !== 'acceptance');
  if (unwritten.length > 0)
    throw new TaskNotFinishedError(
      `task-not-written: ${card.name} has open work outside its acceptance, nothing was changed\n${lined(unwritten)}`,
    );
  const named = new Map(
    asked.pairs.map(({ item, how }) => [taskItemOf(items, item).id, howOf(how)]),
  );
  const closed = [...named.keys()].filter((id) => !open.some((item) => item.id === id));
  if (closed.length > 0)
    throw new Error(`task-item-not-open: ${closed.join(', ')} of ${card.name}`);
  const { rest } = asked;
  const carried = open.map((item) => {
    const waits = card.checkedBy.filter((check) =>
      check.items.some((words) => taskItemOf(items, words).id === item.id),
    );
    const how =
      named.get(item.id) ??
      (waits.length > 0
        ? byRuns(waits)
        : rest === null
          ? null
          : howOf(
              writtenRunName({
                run: rest.run,
                parts: rest.parts === undefined ? undefined : [...rest.parts],
              }),
            ));
    const since = waits.map((check) => check.since).at(-1) ?? known.now;
    return { item, how, since };
  });
  const without = carried.filter(({ how }) => how === null).map(({ item }) => item);
  if (without.length > 0)
    throw new Error(
      `task-check-how-required: say what proves each open item (devkit task written ${card.name} <item> <how>…, or --run <label>), nothing was changed\n${lined(without)}`,
    );
  return {
    ids: open.map(({ id }) => id),
    items: carried.flatMap(({ item, how, since }) =>
      how === null
        ? []
        : [
            {
              task: card.name,
              taskItem: item.id,
              session: known.session,
              since,
              how,
              block: itemBlock(source, item),
            },
          ],
    ),
  };
}

/** Put the list back as it was: the task did not close, so nothing of it is owed there. */
async function restoreList(file: string, before: string, after: string): Promise<void> {
  await withDocumentLock(file, async (lock) => {
    if ((await readFile(file, 'utf8')) !== after)
      throw new Error(
        `check-list-changed-meanwhile: ${path.basename(file)} was written by another session; the items of the task that did not close stand there and are not written twice when it does`,
      );
    const attributes = await stat(file);
    await publishDocument(file, attributes, async (staged) => {
      await writeFileExactMode(staged, before, {
        mode: attributes.mode & 0o777,
        flag: 'wx',
      });
      await lock.assertHeld();
    });
  });
}

/** Close a written task: its open acceptance goes to `list`, and it goes to `done`. */
export async function writeTaskOff(
  task: FoundTask,
  list: FoundTask,
  asked: AskedWritten,
  writer: TaskWriter,
): Promise<{ changed: TaskChanged; carried: readonly CarriedItem[] }> {
  if (list.root !== task.root)
    throw new Error(
      `check-list-elsewhere: ${list.absolute} is in another repository than ${task.card.name}`,
    );
  if (list.absolute === task.absolute)
    throw new Error('check-list-is-the-task: a list does not carry its own items');
  const governing = await documentPassportAt(task.absolute);
  const vocabulary = vocabularyOf(
    declaredVocabulary(governing?.passport.rules?.vocabulary),
  );
  const { zone } = await resolveDocumentStampZone({
    file: task.absolute,
    governing,
    environment: writer.environment,
  });
  const now = writer.now ?? new Date();
  const { items, ids } = carriedFrom(task, await readFile(task.absolute, 'utf8'), asked, {
    vocabulary,
    session: writer.signer?.address ?? null,
    now: documentSecond(new Date(Math.ceil(now.getTime() / 1_000) * 1_000), zone),
  });
  const close = () =>
    changeTask(
      task.absolute,
      { kind: 'done', moved: { items: ids, to: list.card.name } },
      writer,
    );
  if (items.length === 0) return { changed: await close(), carried: [] };
  let before = '';
  let after = '';
  await changeTask(
    list.absolute,
    {
      kind: 'rewrite',
      text: (source) => withCarriedItems(source, items, vocabulary),
      written: (was, now) => {
        before = was;
        after = now;
      },
    },
    { ...writer, signer: null },
  );
  try {
    return { changed: await close(), carried: items };
  } catch (error) {
    if (after !== before)
      await restoreList(list.absolute, before, after).catch((restoreError: unknown) => {
        throw new AggregateError(
          [error, restoreError],
          `${error instanceof Error ? error.message : String(error)}\n${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
        );
      });
    throw error;
  }
}
