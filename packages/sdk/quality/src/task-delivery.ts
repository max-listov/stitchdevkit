import { z } from 'zod';
import { OffsetInstantSchema } from '../../src/wire-primitives.ts';
import { momentRange } from './document-time.ts';
import type { TaskCard } from './task-card-schema.ts';
import { TaskFootprintPathSchema } from './task-footprint.ts';

/*
 * A closed task is written and checked. Whether the change is in what a person has installed is another fact,
 * and the installer is the one that knows it: which build went where, and what in it is not the tree.
 */

const NameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const MomentSchema = z.number().nonnegative().nullable();

/** One file the installed copy has otherwise than the tree it was made from. */
const DeliveryDifferenceSchema = z.strictObject({
  path: TaskFootprintPathSchema,
  /** `newer` in the tree, `other` with neither the newer, `added` to the tree, `gone` from it. */
  kind: z.enum(['newer', 'other', 'added', 'gone']),
  /** When the file of the copy and the one of the tree were changed, in epoch milliseconds. */
  copy: MomentSchema,
  tree: MomentSchema,
});

/** What an installer says of the build it put on a machine. The last one of a product there is the one that counts. */
export const TaskDeliverySchema = z.strictObject({
  schema: z.literal('task-delivery/v1'),
  product: NameSchema,
  machine: NameSchema,
  build: z.string().trim().min(1).max(200),
  installedAt: OffsetInstantSchema,
  /** The sources the product is made of: exact files and `directory/**`. */
  covers: z.array(TaskFootprintPathSchema).min(1).max(256),
  differs: z.array(DeliveryDifferenceSchema).max(100_000),
});
export type TaskDelivery = z.infer<typeof TaskDeliverySchema>;

/** Whether a closed task is in an installed build. */
export interface TaskDelivered {
  /**
   * `changed-since`: the installed files are from the time of the task, and the tree changed them after it was
   * closed. That is mostly the work of others, so it is no sign that the task is missing.
   */
  readonly state: 'delivered' | 'not-delivered' | 'changed-since' | 'unknown';
  /**
   * `false`: the files are only named in the text of the task, or in a directory of its `footprint`, so a
   * difference may be another's, and a file it changed may be one it does not name.
   */
  readonly certain: boolean;
  /** The files that say so. */
  readonly files: readonly string[];
}

const UNKNOWN: TaskDelivered = { state: 'unknown', certain: false, files: [] };

const within = (path: string, pattern: string): boolean =>
  pattern.endsWith('/**') ? path.startsWith(pattern.slice(0, -2)) : path === pattern;
/** Whether two of an exact path and a directory have a file in common. */
const overlap = (left: string, right: string): boolean =>
  within(left.replace(/\*\*$/, ''), right) || within(right.replace(/\*\*$/, ''), left);

/**
 * The text names a file by its name alone, or by a path that is the end of this one or ends with it. A path to
 * another directory of the same part of the product counts too: files move, and a closed task keeps the old path.
 */
function names(text: string, path: string, covers: readonly string[]): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    /* A part of a longer name is another file. */
    if (
      /[\w.-]/.test(text[at - 1] ?? ' ') ||
      /^(?:[\w-]|\.\w)/.test(text.slice(at + name.length))
    )
      continue;
    let start = at;
    while (/[\w./@-]/.test(text[start - 1] ?? ' ')) start -= 1;
    /* `./`, `../` and a path shortened with `...` say nothing of the directories they stand for. */
    const written = text.slice(start, at + name.length).replace(/^.*\.\.\/|^[./]+/, '');
    if (`/${path}`.endsWith(`/${written}`) || `/${written}`.endsWith(`/${path}`))
      return true;
    if (covers.some((part) => within(path, part) && within(written, part))) return true;
  }
  return false;
}

/* A path from the root of the repository: one that is absolute, shortened or of another repository is not. */
const WRITTEN_FILE = /(?<![\w./:@-])(?:\.\/)?((?:[\w@.-]+\/)+[\w@.-]*\.\w+)(?![\w/-])/g;

/** The files of the product the text names by their whole path. A name alone may be the file of another part. */
const filesWritten = (text: string, covers: readonly string[]): string[] => [
  ...new Set(
    [...text.matchAll(WRITTEN_FILE)].flatMap(([, path]) =>
      path !== undefined && covers.some((part) => within(path, part)) ? [path] : [],
    ),
  ),
];

/** A difference as it is judged: a file that was moved is one, known by both of its paths. */
interface Difference {
  readonly paths: readonly string[];
  readonly copy: number | null;
  readonly tree: number | null;
}

/**
 * A file moved in the tree is `gone` from one place and `added` to another. The one that is installed is the
 * one that is gone, so its time is the time of the copy. Only a name with one of each is taken for a move.
 */
function differencesOf(delivery: TaskDelivery): Difference[] {
  const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  const ofKind = (kind: 'gone' | 'added') =>
    Map.groupBy(
      delivery.differs.filter((one) => one.kind === kind),
      ({ path }) => nameOf(path),
    );
  const gone = ofKind('gone');
  const added = ofKind('added');
  return delivery.differs.flatMap(({ path, kind, copy, tree }) => {
    const [from, ...others] = gone.get(nameOf(path)) ?? [];
    const moved =
      from !== undefined && others.length === 0 && added.get(nameOf(path))?.length === 1;
    if (moved && kind === 'gone') return [];
    return moved && kind === 'added'
      ? [{ paths: [path, from.path], copy: from.copy, tree }]
      : [{ paths: [path], copy, tree }];
  });
}

const filesOf = (differences: readonly Difference[]): string[] =>
  differences.flatMap(({ paths }) => paths.slice(0, 1));
const rangeOf = (written: string | null) =>
  written === null ? null : momentRange(written);

/**
 * Whether the change of a closed task is in the build, `null` for a task that is not closed.
 *
 * The files of a task are those of its `footprint`; without one, the files its text names, and that is a guess.
 * A difference counts when the file was changed in the tree after the task began and the installed one is from
 * before it was closed. With none, a task closed before the installation is `delivered`: for certain by its
 * `footprint`, likely by the whole paths in its text. What the files do not decide is `unknown`, never
 * `delivered`; so is a time of the task that cannot be read where it is needed.
 */
export function taskDelivery(
  card: Pick<TaskCard, 'stage' | 'created' | 'completed' | 'footprint'>,
  text: string,
  delivery: TaskDelivery,
): TaskDelivered | null {
  if (card.stage !== 'done') return null;
  const created = rangeOf(card.created);
  const completed = rangeOf(card.completed);
  const footprint = card.footprint?.paths ?? null;
  const missing: Difference[] = [];
  const later: Difference[] = [];
  let undecided = false;
  for (const difference of differencesOf(delivery)) {
    const { paths, copy, tree } = difference;
    const itsOwn = paths.some((path) =>
      footprint === null
        ? names(text, path, delivery.covers)
        : footprint.some((pattern) => within(path, pattern)),
    );
    if (!itsOwn) continue;
    if (tree !== null && created !== null && tree < created.from) continue;
    const unread =
      (tree !== null && created === null) || (copy !== null && completed === null);
    const before = copy === null || completed === null || copy < completed.to;
    const changedLater =
      copy !== null &&
      created !== null &&
      copy >= created.from &&
      (tree === null || (completed !== null && tree >= completed.to));
    if (!unread && before) (changedLater ? later : missing).push(difference);
    /* A moved file that was installed after the task may still lack its last change: nothing says which. */
    if (unread || (!before && paths.length > 1)) undecided = true;
  }
  if (missing.length > 0)
    return {
      state: 'not-delivered',
      certain: missing.some(
        ({ paths, copy }) =>
          paths.some((path) => footprint?.includes(path)) &&
          (copy === null || (created !== null && copy < created.from)),
      ),
      files: filesOf(missing),
    };
  if (later.length > 0)
    return { state: 'changed-since', certain: false, files: filesOf(later) };
  if (undecided || completed === null || completed.to > Date.parse(delivery.installedAt))
    return UNKNOWN;
  if (footprint !== null)
    return footprint.some((path) => delivery.covers.some((of) => overlap(path, of)))
      ? { state: 'delivered', certain: true, files: [] }
      : UNKNOWN;
  const written = filesWritten(text, delivery.covers);
  return written.length > 0
    ? { state: 'delivered', certain: false, files: written }
    : UNKNOWN;
}
