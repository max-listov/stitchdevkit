import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runReleaseHistoryCli } from '../src/release-history/cli.ts';
import type { ReleaseFailureNote } from '../src/release-history/failure-note-contract.ts';
import {
  acceptReleaseFailureNotes,
  readReleaseFailureNotes,
  withdrawReleaseFailureNote,
  writeReleaseFailureNote,
} from '../src/release-history/failure-notes.ts';
import { readNodeReleases } from '../src/release-history/read.ts';
import { keep, release } from './fixtures/release-history-machine.ts';

const tempRoot = temporaryRoots();
const history = async () => path.join(await tempRoot('failure-notes-'), 'history');
const said = (id: string, cause = 'the registry was down') => ({
  release: id,
  cause,
  action: null,
  tasks: [],
  who: 'keeper',
});
const imported = (at: number, more: Partial<ReleaseFailureNote> = {}) => ({
  id: crypto.randomUUID(),
  release: crypto.randomUUID(),
  cause: `cause ${at}`,
  action: null,
  tasks: [],
  who: null,
  at: new Date(at).toISOString(),
  withdrawn: null,
  ...more,
});

test('a note is written, read with its release and taken back, and one mark speaks for both', async () => {
  const root = await history();
  const failed = release(1, { outcome: 'failed', reason: 'exit 1' });
  const fine = release(2);
  await keep(root, [failed, fine]);
  const before = await readNodeReleases({ failureNotes: true }, root);
  expect(before.failureNotes).toEqual([]);
  expect(await readNodeReleases({}, root)).not.toHaveProperty('failureNotes');

  const note = await writeReleaseFailureNote(said(failed.id), { root });
  /* The same words again are the same note. */
  expect(await writeReleaseFailureNote(said(failed.id), { root })).toEqual(note);
  const page = await readNodeReleases({ failureNotes: true }, root);
  expect(page.failureNotes).toEqual([note]);

  const next = await readNodeReleases({ after: before.mark, failureNotes: true }, root);
  expect(next).toMatchObject({ continued: true, releases: [], failureNotes: [note] });
  expect(next.mark).toBe(page.mark);
  const quiet = await readNodeReleases({ after: next.mark, failureNotes: true }, root);
  expect(quiet).toMatchObject({ releases: [], failureNotes: [], mark: next.mark });

  const back = await withdrawReleaseFailureNote(
    { id: note.id, why: 'another release', who: 'keeper' },
    { root },
  );
  expect(back.withdrawn).toMatchObject({ why: 'another release' });
  /* A list has what stands; whoever follows the changes is told to drop it. */
  expect((await readNodeReleases({ failureNotes: true }, root)).failureNotes).toEqual([]);
  expect(
    (await readNodeReleases({ after: next.mark, failureNotes: true }, root)).failureNotes,
  ).toEqual([back]);
  expect(await readReleaseFailureNotes(failed.id, root)).toEqual([back]);
  await expect(
    withdrawReleaseFailureNote({ id: note.id, why: 'again', who: null }, { root }),
  ).rejects.toThrow('release-failure-note-withdrawn');
});

test('a release that did not fail, or that nobody knows, takes no note', async () => {
  const root = await history();
  const fine = release(1);
  await keep(root, [fine]);
  await expect(writeReleaseFailureNote(said(fine.id), { root })).rejects.toThrow(
    'release-not-failed',
  );
  await expect(
    writeReleaseFailureNote(said(crypto.randomUUID()), { root }),
  ).rejects.toThrow('release-not-in-history');
  expect(await readReleaseFailureNotes(fine.id, root)).toEqual([]);
});

test('releases and notes that changed together are read in parts and none is lost', async () => {
  const root = await history();
  const made = Array.from({ length: 7 }, (_, index) =>
    release(index + 1, { outcome: 'failed' }),
  );
  for (const one of made) {
    await keep(root, [one]);
    await writeReleaseFailureNote(said(one.id, `why ${one.version}`), { root });
  }
  for (const maxBytes of [undefined, 1]) {
    const heard: string[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await readNodeReleases(
        { after, failureNotes: true, limit: 3 },
        root,
        maxBytes === undefined ? {} : { maxBytes },
      );
      heard.push(...page.releases.map(({ id }) => `release ${id}`));
      heard.push(...(page.failureNotes ?? []).map((note) => `note ${note.release}`));
      if (page.mark === after) break;
      after = page.mark;
    }
    expect(heard.toSorted()).toEqual(
      made.flatMap(({ id }) => [`note ${id}`, `release ${id}`]).toSorted(),
    );
  }
});

test('notes another keeper has come in once, with or without their release', async () => {
  const root = await history();
  const notes = Array.from({ length: 726 }, (_, index) => imported(index));
  const count = { added: 726, updated: 0, known: 0, dryRun: false };
  expect(await acceptReleaseFailureNotes(notes, { root })).toEqual(count);
  expect(await acceptReleaseFailureNotes(notes, { root })).toEqual({
    added: 0,
    updated: 0,
    known: 726,
    dryRun: false,
  });
  const [first] = notes;
  if (!first) throw new Error('a note was made');
  const withdrawn = { ...first, withdrawn: { why: 'wrong', who: null, at: first.at } };
  expect(await acceptReleaseFailureNotes([withdrawn], { root })).toMatchObject({
    updated: 1,
  });
  /* What was taken back here does not stand again because somebody still has it. */
  expect(await acceptReleaseFailureNotes([first], { root })).toMatchObject({ known: 1 });

  const all = await readNodeReleases(
    { after: null, failureNotes: true, limit: 500 },
    root,
  );
  expect(all.failureNotes).toHaveLength(500);
  expect(await readReleaseFailureNotes(first.release, root)).toEqual([withdrawn]);
});

test('the command writes a note, names what has none and takes one back', async () => {
  const root = await history();
  const failed = release(1, { outcome: 'failed', reason: 'exit 1' });
  await keep(root, [failed, release(2)]);
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    const place = { root, ownNames: ['node-1'] };
    const code = await runReleaseHistoryCli({
      args,
      place,
      write: (line) => lines.push(line),
    });
    return { code, text: lines.join('\n') };
  };
  const listed = await run('list');
  expect(listed.text).toContain('(no note) exit 1');
  expect(listed.text).toContain('1 failed without a note');
  const noted = await run(
    ...['note', failed.id, '--cause', 'no space left', '--action', 'the disk is watched'],
    ...[
      '--tasks',
      'owner/repo:watch.md, owner/repo:clean.md',
      '--who',
      'keeper',
      '--json',
    ],
  );
  expect(noted.code).toBe(0);
  const note = JSON.parse(noted.text);
  expect(note).toMatchObject({
    release: failed.id,
    action: 'the disk is watched',
    tasks: ['owner/repo:watch.md', 'owner/repo:clean.md'],
    who: 'keeper',
  });
  expect((await run('list')).text).not.toContain('no note');
  const shown = await run('show', failed.id);
  expect(shown.text).toContain('cause: no space left');
  expect(shown.text).toContain(`note ${note.id}`);
  const back = await run('note', '--withdraw', note.id, '--why', 'it was the network');
  expect(back.text).toContain('withdrawn: it was the network');
  expect((await run('list')).text).toContain('(no note) exit 1');
  await expect(run('note', failed.id)).rejects.toThrow('--cause');
});

test('a file of notes is judged whole, tried first and taken in once', async () => {
  const root = await history();
  const file = path.join(root, '../notes.ndjson');
  await mkdir(path.dirname(file), { recursive: true });
  const accept = async (lines: readonly unknown[], ...more: string[]) => {
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const said: string[] = [];
    await runReleaseHistoryCli({
      args: ['accept', file, '--notes', '--from', 'the old keeper', '--json', ...more],
      place: { root, ownNames: ['node-1'] },
      write: (line) => said.push(line),
    });
    return JSON.parse(said.join('\n'));
  };
  const notes = [imported(1), imported(2)];
  await expect(accept([...notes, { ...imported(3), release: 'old' }])).rejects.toThrow(
    'line 3: release',
  );
  const added = { added: 2, updated: 0, known: 0 };
  expect(await accept(notes, '--dry-run')).toEqual({ ...added, dryRun: true });
  expect(await accept(notes)).toEqual({ ...added, dryRun: false });
  expect(await accept(notes)).toMatchObject({ added: 0, known: 2 });
});
