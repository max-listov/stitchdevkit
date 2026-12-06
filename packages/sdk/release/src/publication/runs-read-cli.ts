#!/usr/bin/env bun

import { runNodeCommandMain } from '../node/commands/answer.ts';
import type { PublicationRunSearch } from './observation-contract.ts';
import { describePublicationRun } from './projection.ts';
import { type PublicationRead, preparePublicationRead } from './runs-head.ts';
import { findPublicationRuns, readPublicationRunsFromTail } from './runs-read.ts';

/**
 * The publication ledger, as something a remote reader may be authorized for.
 *
 * It was a `--read` switch on the command that writes, and that made the last
 * hop impossible: a remote reader is authorized command by command, and the
 * writer must never be in a read allowlist. So a run was recorded, correct and
 * verifiable, and the one person who asks the question could not be shown it —
 * the record existed and nobody could see it, which is the same as not having
 * it.
 *
 * One name, one effect. That rule is the whole point of the command registry,
 * and putting both effects behind one name was breaking it in the place it was
 * written to protect.
 */
export async function runPublicationRunsRead(input: {
  args: string[];
  root?: string;
  write?: (value: string) => void;
  prepared?: PublicationRead;
}): Promise<number> {
  const write = input.write ?? console.log;
  const query = input.prepared ?? (await preparePublicationRead(input));
  if (query.head !== null) {
    write(query.head);
    return 0;
  }
  const { root, format, limit, maxBytes, version, projectId, tail } = query;
  /*
   * A question about the ledger is answered by the ledger, not by whichever page
   * came back. Asking for a version used to mean reading the first page and
   * judging by eye, and the record bound is not a run bound — so the page shows
   * the oldest few runs of a journal with thousands of records.
   */
  if (tail === null) {
    const search = await findPublicationRuns({
      root,
      version,
      projectId,
      /*
       * `--limit` bounds the search's reading, not a page of it: the caller asked
       * how much of the ledger this command may read, and a search that took the
       * number as a page size would read the whole journal anyway while claiming
       * to be bounded.
       */
      maxRecords: limit,
      strict: true,
    });
    write(
      format === 'json'
        ? JSON.stringify(search)
        : describePublicationSearch(search, asked({ version, projectId })),
    );
    return search.complete ? 0 : 2;
  }
  const page = await readPublicationRunsFromTail(tail, { strict: true, maxBytes });
  write(
    format === 'json'
      ? JSON.stringify(page)
      : page.status === 'cursor-reset'
        ? `the cursor needs a replay (${page.reason}); start without --cursor`
        : page.status === 'expired-cursor'
          ? `the cursor has expired; the oldest available is ${page.firstAvailableCursor ?? 'none'}; start without --cursor`
          : page.status === 'oversized'
            ? `the publication page exceeds --max-bytes (${page.observedBytes} > ${page.maxBytes} bytes${page.cursor ? ` at ${page.cursor}` : ''}); increase --max-bytes`
            : [
                ...(page.runs.length === 0 && page.complete
                  ? [
                      'no publication runs recorded — a run is written by the pipeline that publishes it',
                    ]
                  : page.runs.map(describePublicationRun)),
                describePublicationPageBound(page),
              ].join('\n'),
  );
  return 0;
}

function asked(options: { version?: string; projectId?: string }): string {
  return [
    options.version === undefined ? null : `version ${options.version}`,
    options.projectId === undefined ? null : `project ${options.projectId}`,
  ]
    .filter((entry) => entry !== null)
    .join(' and ');
}

/**
 * The line that stops a page from reading as the ledger.
 *
 * Printed on every page including the last, because the difference between "this
 * is all of it" and "this is the first window of it" is the whole point and a
 * line that appears only sometimes is a line nobody learns to look for. The
 * continuation is given as the command to run, not as a cursor to assemble.
 */
function describePublicationPageBound(page: {
  runs: readonly unknown[];
  recordsRead: number;
  complete: boolean;
  nextCursor: string | null;
}): string {
  const seen = `${page.runs.length} run(s) folded from ${page.recordsRead} journal record(s)`;
  return page.complete
    ? `${seen} — this is the whole ledger after the given cursor`
    : `${seen} — MORE REMAIN, so this is not the ledger; next page: publication-runs-read --cursor ${page.nextCursor ?? ''}`;
}

/**
 * A search result, said so that "not found" cannot be mistaken for "not looked".
 */
function describePublicationSearch(search: PublicationRunSearch, asking: string): string {
  const lines = search.runs.map(describePublicationRun);
  if (!search.complete)
    return [
      ...lines,
      `the search stopped at its bound after ${search.recordsRead} record(s), so this answers nothing about the rest of the ledger; a search always starts at the oldest record, so read past it page by page: publication-runs-read --cursor ${search.nextCursor ?? ''}`,
    ].join('\n');
  return search.runs.length === 0
    ? `no run matching ${asking} anywhere in the ledger — searched all ${search.recordsRead} record(s)`
    : [
        ...lines,
        `${search.runs.length} run(s) matching ${asking}, searched all ${search.recordsRead} record(s)`,
      ].join('\n');
}

if (import.meta.main)
  await runNodeCommandMain(
    'publication-runs-read',
    () => runPublicationRunsRead({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
