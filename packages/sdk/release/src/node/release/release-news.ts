import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../../../../src/bounded-file.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { createPathWatch } from '../../../../src/path-watch.ts';
import { ReleaseHistoryMarkSchema } from '../../release-history/contract.ts';
import {
  NODE_RELEASE_NEWS_SCHEMA_ID,
  type NodeReleaseNewsWriter,
} from '../../release-history/news-contract.ts';
import { readNodeReleases } from '../../release-history/read.ts';
import { roots } from '../observation/observation-journal-layout.ts';

/** Releases are put into one signal up to this weight, and one release may outweigh it. */
const PAGE_BYTES = 32 * 1024;
/** The adapter refuses more than 64 KiB; a release heavier than this is left to the history. */
const MOST_BYTES = 60 * 1024;
/** More changes than this at once are a handover, not news: one signal says that the history has to be read. */
const RELEASES_TOLD = 50;
/** A record is written beside its place and renamed: both are one change of the directory. */
const SETTLE_MS = 5;
const FIRST_RETRY_MS = 1_000;
const LONGEST_RETRY_MS = 30_000;
const SENT_FILE = 'news-sent.json';
const SENT_BYTES = 4_096;

const SentSchema = z.strictObject({
  schema: z.literal('node-release-news-sent/v1'),
  topic: z.string().min(1).max(200),
  mark: ReleaseHistoryMarkSchema,
});

/** The mark of the last signal the broker took on `topic`; `null` before the first and for another topic. */
async function sentMark(history: string, topic: string): Promise<string | null> {
  const text = await readBoundedRegularFileOrNull(
    path.join(history, SENT_FILE),
    SENT_BYTES,
  );
  const read = SentSchema.safeParse(text === null ? null : parseJsonOrNull(text));
  return read.success && read.data.topic === topic ? read.data.mark : null;
}

async function keepSentMark(history: string, topic: string, mark: string): Promise<void> {
  const sent = SentSchema.parse({ schema: 'node-release-news-sent/v1', topic, mark });
  await writeFileAtomic(path.join(history, SENT_FILE), `${JSON.stringify(sent)}\n`, {
    mode: 0o640,
  });
}

export interface ReleaseNewsInput {
  readonly node: string;
  readonly topic: string;
  /** The directory of the release history. */
  readonly history: string;
  readonly notify: (news: NodeReleaseNewsWriter) => Promise<void>;
  /** Take into the history what the journals say; it throws when it could not, and is asked again. */
  readonly follow: () => Promise<unknown>;
  /** The roots of the journals that releases are written into, as they stand now. */
  readonly journals: () => Promise<readonly string[]>;
  /** Files whose change may add a journal. */
  readonly indexes: readonly string[];
  readonly report?: (line: string) => void;
  readonly retryMs?: number;
}

/** Send what the history learned since the last signal, and remember each signal the broker took. */
async function tellReleaseNews(
  input: Pick<ReleaseNewsInput, 'history' | 'node' | 'notify' | 'topic'>,
): Promise<void> {
  const { history, node, topic } = input;
  let after = await sentMark(history, topic);
  if (after === null) {
    /* The first signal follows what is there: a new subscriber reads the past from the history. */
    const { mark } = await readNodeReleases({ limit: 1 }, history);
    if (mark !== null) await keepSentMark(history, topic, mark);
    return;
  }
  const tell = async (
    from: string | null,
    releases: NodeReleaseNewsWriter['releases'],
    failureNotes: NodeReleaseNewsWriter['failureNotes'],
    mark: string,
  ): Promise<boolean> => {
    const news: NodeReleaseNewsWriter = {
      schema: NODE_RELEASE_NEWS_SCHEMA_ID,
      node,
      releases,
      failureNotes,
      after: from,
      mark,
    };
    if (Buffer.byteLength(JSON.stringify(news)) > MOST_BYTES) return false;
    await input.notify(news);
    await keepSentMark(history, topic, mark);
    return true;
  };
  for (;;) {
    const question = { after, limit: RELEASES_TOLD, failureNotes: true };
    const page = await readNodeReleases(question, history, { maxBytes: PAGE_BYTES });
    const { failureNotes = [], mark, releases } = page;
    if (mark === null || releases.length + failureNotes.length === 0) return;
    const goesOn = page.continued === true;
    if (
      !goesOn ||
      page.total > RELEASES_TOLD ||
      !(await tell(after, releases, failureNotes, mark))
    ) {
      const { mark: head } = await readNodeReleases({ limit: 1 }, history);
      await tell(goesOn ? after : null, [], [], head ?? mark);
      return;
    }
    after = mark;
  }
}

export interface ReleaseNewsTeller {
  /** A watch of the file system that failed: the owner of the service decides, and nothing is polled. */
  readonly failed: Promise<Error>;
  close(): Promise<void>;
}

/**
 * Tell the topic of the node about each release the moment a journal says something new: a deployment or a
 * publication, a success or a failure, whole and in one signal. It is driven by the journals themselves and
 * has no period; while nothing is released it does nothing. A signal the broker did not take is sent again,
 * together with what came after it.
 */
export async function startReleaseNews(
  input: ReleaseNewsInput,
): Promise<ReleaseNewsTeller> {
  const report = input.report ?? ((line: string) => console.error(line));
  const firstRetry = input.retryMs ?? FIRST_RETRY_MS;
  let retry = firstRetry;
  let stopped = false;
  let due = false;
  const said = new Set<string>();
  let active: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pass = async (): Promise<void> => {
    due = false;
    try {
      const journals = await input.journals();
      await watch.update([
        ...input.indexes.map((file) => ({ path: file })),
        ...journals.map((root) => ({ path: roots(root).entries, directory: true })),
      ]);
      await input.follow();
      if (stopped) return;
      await tellReleaseNews(input);
      if (said.size > 0) report('release-news-told-again');
      said.clear();
      retry = firstRetry;
    } catch (error) {
      if (stopped) return;
      const line = `release-news-not-told: ${error instanceof Error ? error.message : String(error)}`;
      if (!said.has(line)) report(line);
      said.add(line);
      schedule(retry);
      retry = Math.min(retry * 2, LONGEST_RETRY_MS);
    }
  };
  const schedule = (delay: number): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      active = pass().finally(() => {
        active = null;
        if (due) schedule(SETTLE_MS);
      });
    }, delay);
  };
  const watch = createPathWatch(() => {
    due = true;
    if (active === null) schedule(SETTLE_MS);
  });
  schedule(0);
  return {
    failed: watch.failed,
    close: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      watch.close();
      await active;
    },
  };
}
