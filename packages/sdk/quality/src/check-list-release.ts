import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readRuns } from '../../src/run-record.ts';
import { repositoryAt } from '../../src/run-repository.ts';
import type { RunTime } from '../../src/run-times.ts';
import { readWorktreeRevision } from '../../src/worktree-revision.ts';
import { type CheckListEntry, checkListEntries, describeEntry } from './check-list.ts';
import { documentPassportAt } from './document-passport.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { describeProject } from './project/describe.ts';
import type { FoundTask } from './task-find.ts';
import { vocabularyOf } from './task-move.ts';

/*
 * Whether a common list lets a tree out. The checks of many tasks lie in one place, and their tasks are closed
 * already: nothing but this list knows that something of the release is not proven.
 */

const HeldSchema = z.strictObject({
  task: z.string(),
  item: z.string().nullable(),
  text: z.string(),
  why: z.string(),
});

export const ShippableSchema = z.strictObject({
  list: z.string(),
  isShippable: z.boolean(),
  /** The checks that hold the release, each with why. */
  held: z.array(HeldSchema),
  proven: z.number().int().nonnegative(),
  /** Open checks that can be seen only once the release is out; they hold nothing. */
  afterRelease: z.number().int().nonnegative(),
  /** Checks proven by runs of other repositories, whose tree is not the one that goes out. */
  ofOtherRepositories: z.number().int().nonnegative(),
});
export type Shippable = z.infer<typeof ShippableSchema>;

const RUN_IDS = /`([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`/g;

interface Released {
  readonly tree: string | null;
  readonly repository: string | null;
}

/** Why a ticked check does not prove this tree; `elsewhere` when its runs are of another repository. */
async function provenElsewhere(
  entry: CheckListEntry,
  released: Released,
  runNamed: (id: string, entry: CheckListEntry) => Promise<RunTime | null>,
): Promise<string | 'elsewhere' | null> {
  const ids = entry.block.flatMap((line) =>
    [...line.matchAll(RUN_IDS)].flatMap(([, id]) => id ?? []),
  );
  let isElsewhere = false;
  for (const id of ids) {
    const run = await runNamed(id, entry);
    if (run === null)
      return `run ${id} is not kept on this machine, so its tree is not known`;
    if (run.repository !== null && run.repository !== released.repository) {
      isElsewhere = true;
      continue;
    }
    const tree = run.revision?.tree ?? null;
    if (tree === null) return `run ${id} did not keep which tree it was of`;
    if (tree !== released.tree)
      return `run ${id} was of another tree than the one released`;
  }
  return isElsewhere ? 'elsewhere' : null;
}

/** Judge a list against the tree of a directory: every check of it proven, and by runs of these very files. */
export async function judgeCheckList(
  { card, absolute }: FoundTask,
  input: { readonly tree: string; readonly progressRoot: string },
): Promise<Shippable> {
  const vocabulary = vocabularyOf(
    declaredVocabulary((await documentPassportAt(absolute))?.passport.rules?.vocabulary),
  );
  const entries = checkListEntries(await readFile(absolute, 'utf8'), vocabulary);
  const repository = await repositoryAt(input.tree);
  /* A result written into the list would make another tree of the one it proves. */
  if (repository !== null && repository === (await repositoryAt(path.dirname(absolute))))
    throw new Error(
      `check-list-in-released-tree: ${card.name} lies in the tree that is released, and every result written into it changes that tree; keep the list in the working repository of the project`,
    );
  const released: Released = {
    tree: (await readWorktreeRevision(input.tree))?.tree ?? null,
    repository,
  };
  const own = (await describeProject(input.tree)).project;
  const kept = new Map<string, readonly RunTime[]>();
  const runNamed = async (id: string, entry: CheckListEntry): Promise<RunTime | null> => {
    for (const { run: label, project = own } of entry.runs) {
      const name = JSON.stringify([label, project]);
      const runs =
        kept.get(name) ??
        (await readRuns(input.progressRoot, { key: { label, project } })).flatMap(
          (read) => read.runs,
        );
      kept.set(name, runs);
      const found = runs.find((run) => run.id === id);
      if (found !== undefined) return found;
    }
    return null;
  };
  const held: Shippable['held'] = [];
  let proven = 0;
  let afterRelease = 0;
  let ofOtherRepositories = 0;
  for (const entry of entries) {
    const { task, taskItem: item, how, returned } = entry;
    const hold = (why: string) => held.push({ task, item, text: entry.item.text, why });
    if (entry.item.state === 'open') {
      if (how?.isAfterRelease === true) afterRelease += 1;
      else hold(returned ?? 'open');
      continue;
    }
    const why = await provenElsewhere(entry, released, runNamed);
    if (why !== null && why !== 'elsewhere') {
      hold(why);
      continue;
    }
    proven += 1;
    if (why === 'elsewhere') ofOtherRepositories += 1;
  }
  return {
    list: card.name,
    isShippable: held.length === 0,
    held,
    proven,
    afterRelease,
    ofOtherRepositories,
  };
}

export function describeShippable(answer: Shippable): string[] {
  const { list, held, proven, afterRelease, ofOtherRepositories } = answer;
  const counts = [
    `${proven} proven`,
    ...(ofOtherRepositories === 0
      ? []
      : [`${ofOtherRepositories} of them by runs of other repositories`]),
    `${afterRelease} to see after the release`,
  ].join(', ');
  return [
    held.length === 0
      ? `${list} lets the release out: ${counts}`
      : `check-list-open: ${held.length} of ${list} hold the release (${counts})`,
    ...held.map(
      (one) =>
        `  ${describeEntry({ task: one.task, taskItem: one.item })}: ${one.text} — ${one.why}`,
    ),
  ];
}
