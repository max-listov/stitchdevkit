import { z } from 'zod';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  contractNonEmptyString,
  contractString,
} from '../contract/node-contract-primitives.ts';
import {
  contractArray,
  contractLiteral,
  contractNullable,
  contractObject,
  type ReaderOf,
  type WriterOf,
} from '../contract/node-contract-shape.ts';
import {
  MARK_PATTERN,
  type NodeReleaseSummary,
  NodeReleaseSummaryContract,
} from './contract.ts';
import {
  type ReleaseFailureNote,
  ReleaseFailureNoteContract,
} from './failure-note-contract.ts';

export const NODE_RELEASE_NEWS_SCHEMA_ID = 'node-release-news/v1';

const NodeReleaseNewsContract = contractObject(
  {
    schema: contractLiteral(NODE_RELEASE_NEWS_SCHEMA_ID),
    /** The machine that made the releases, by the name it gives itself. */
    node: contractNonEmptyString(128),
    /**
     * Each release that said something new, whole as it stands now, the oldest change first. Empty when the
     * change was too much for one signal: then the history is read after the mark the reader holds.
     */
    releases: contractArray(NodeReleaseSummaryContract),
    /** Each note on a failure that was written or withdrawn, also of a release told long ago. */
    failureNotes: contractArray(ReleaseFailureNoteContract),
    /** The mark the signal before this one ended with; `null` when nothing was sent before it. */
    after: contractNullable(contractString({ pattern: MARK_PATTERN })),
    /** How far the history has come with these releases. It is given to `after` of a reading as it is. */
    mark: contractString({ pattern: MARK_PATTERN }),
  },
  { title: NODE_RELEASE_NEWS_SCHEMA_ID },
);
/** `node-release-news/v1` as a node sends it on the topic of its releases. */
export type NodeReleaseNewsWriter = WriterOf<typeof NodeReleaseNewsContract>;
/** `node-release-news/v1` as a reader of any version takes it. */
export type NodeReleaseNews = ReaderOf<typeof NodeReleaseNewsContract>;
export const NodeReleaseNewsSchema: z.ZodType<NodeReleaseNews> =
  NodeReleaseNewsContract.reader;

/** What a signal is to a reader that has read the history up to its own mark. */
export type ReleaseNewsReading =
  /** Take these releases, and keep `mark` in place of the one before. Nothing else has to be read. */
  | {
      readonly status: 'new';
      readonly releases: readonly NodeReleaseSummary[];
      readonly failureNotes: readonly ReleaseFailureNote[];
      readonly mark: string;
    }
  /** The reader has it already: a signal delivered twice, or one its reading was ahead of. */
  | { readonly status: 'known' }
  /** Something came between: read the history once, `after` the mark the reader holds. */
  | { readonly status: 'missed' }
  /** Another kind of signal on the same topic. */
  | { readonly status: 'other' };

const MarkSchema = z.tuple([z.string(), z.int().min(0)]);

/** The history a mark belongs to and the change it stands at. Written without `Buffer`: a browser reads it. */
function placeOf(mark: string | null): z.infer<typeof MarkSchema> | null {
  if (mark === null) return null;
  const encoded = mark
    .slice(mark.indexOf('_') + 1)
    .replaceAll('-', '+')
    .replaceAll('_', '/');
  try {
    const parsed = MarkSchema.safeParse(parseJsonOrNull(atob(encoded)));
    return parsed.success ? parsed.data : null;
  } catch {
    // tolerates: a mark that is no base64 stands nowhere, and the reader is told to read once.
    return null;
  }
}

/**
 * Judge one signal against the mark a reader holds: whether its releases can be taken as they are, are known,
 * or something was missed before them. `mark` is the one of the last page read or the last signal taken, and
 * `null` before the first.
 */
export function readReleaseNews(data: unknown, mark: string | null): ReleaseNewsReading {
  const read = NodeReleaseNewsSchema.safeParse(
    typeof data === 'string' ? parseJsonOrNull(data) : data,
  );
  if (!read.success) return { status: 'other' };
  const news = read.data;
  const held = placeOf(mark);
  const from = placeOf(news.after);
  const to = placeOf(news.mark);
  if (held === null || to === null || held[0] !== to[0]) return { status: 'missed' };
  if (to[1] <= held[1]) return { status: 'known' };
  if (
    from === null ||
    from[0] !== held[0] ||
    from[1] > held[1] ||
    news.releases.length + news.failureNotes.length === 0
  )
    return { status: 'missed' };
  const { failureNotes, releases } = news;
  return { status: 'new', releases, failureNotes, mark: news.mark };
}
