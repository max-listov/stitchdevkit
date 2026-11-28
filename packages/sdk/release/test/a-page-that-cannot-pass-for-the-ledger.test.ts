import { describe, expect, test } from 'bun:test';
import { cp, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { testRequiring } from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { roots } from '../src/node/observation/observation-journal-layout.ts';
import { runPublicationObserve } from '../src/publication/observe-cli.ts';
import {
  openPublicationTail,
  publicationTailRefusal,
} from '../src/publication/runs-cursor.ts';
import {
  findPublicationRuns,
  readPublicationRuns,
  readPublicationRunsFromTail,
} from '../src/publication/runs-read.ts';
import { runPublicationRunsRead } from '../src/publication/runs-read-cli.ts';

/** The three transitions one run of this fixture writes, in order. */
const TRANSITIONS: readonly { stage: string; state: string }[] = [
  { stage: 'gate', state: 'running' },
  { stage: 'publish', state: 'running' },
  { stage: 'publish', state: 'verified' },
];

const tempRoot = temporaryRoots();

async function ledger(versions: readonly string[]): Promise<string> {
  const root = await tempRoot('devkit-ledger-page-');
  for (const [index, version] of versions.entries()) {
    const run = `a0000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    for (const { stage, state } of TRANSITIONS) {
      expect(
        await runPublicationObserve({
          args: [
            '--root',
            root,
            '--project',
            'example-project',
            '--registry',
            'github',
            '--package',
            'example-package',
            '--version',
            version,
            '--tag',
            `v${version}`,
            '--sha',
            String(index + 1)
              .repeat(40)
              .slice(0, 40),
            '--run',
            run,
            '--stages',
            'gate,publish',
            '--stage',
            stage,
            '--state',
            state,
          ],
          write: () => {},
        }),
      ).toBe(0);
    }
  }
  return root;
}

function printed(): { write: (value: string) => void; lines: () => string } {
  const seen: string[] = [];
  return { write: (value) => seen.push(value), lines: () => seen.join('\n') };
}

describe('a page that cannot pass for the ledger', () => {
  test('a bounded page says so, and says it in runs and records both', async () => {
    /*
     * The bound is on records and the answer is in runs, so the two numbers do not
     * correspond: three versions here are nine records, and a limit of four folds
     * two runs out of the first four records. Reported as a list of runs and
     * nothing else, that reads exactly like the whole journal — which is how eight
     * runs of a two-and-a-half-thousand-record ledger were sent to another project
     * as its entire contents.
     */
    const root = await ledger(['1.0.0', '1.1.0', '1.2.0']);
    const page = await readPublicationRuns({ root, limit: 4 });
    if (page.status !== 'ok') throw new Error(page.status);
    expect(page.recordsRead).toBe(4);
    expect(page.complete).toBe(false);
    expect(page.runs.length).toBeLessThan(3);
  });

  test('the last page says it is the last, and the human line says which', async () => {
    const root = await ledger(['1.0.0']);
    const whole = printed();
    expect(
      await runPublicationRunsRead({
        args: ['--root', root, '--format', 'human'],
        write: whole.write,
      }),
    ).toBe(0);
    expect(whole.lines()).toContain('this is the whole ledger');
    expect(whole.lines()).not.toContain('MORE REMAIN');

    const bounded = printed();
    expect(
      await runPublicationRunsRead({
        args: ['--root', root, '--limit', '2', '--format', 'human'],
        write: bounded.write,
      }),
    ).toBe(0);
    expect(bounded.lines()).toContain('MORE REMAIN');
    expect(bounded.lines()).toMatch(/--cursor v2-00000000000000000002-[0-9a-f]{64}/);
  });

  test('the default output carries the bound as a field nothing has to notice', async () => {
    const root = await ledger(['1.0.0', '1.1.0']);
    const json = printed();
    await runPublicationRunsRead({
      args: ['--root', root, '--limit', '3'],
      write: json.write,
    });
    const parsed = JSON.parse(json.lines());
    expect(parsed.complete).toBe(false);
    expect(parsed.recordsRead).toBe(3);
  });

  test('a version on a later page is found, because the search reads the ledger', async () => {
    /*
     * The one that cost a false statement to another project: the answer lay past
     * the first page, and the first page was read as the journal.
     */
    const root = await ledger(['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0']);
    const first = await readPublicationRuns({ root, limit: 3 });
    if (first.status !== 'ok') throw new Error(first.status);
    expect(first.runs.map((run) => run.version)).not.toContain('1.4.0');

    const search = await findPublicationRuns({ root, version: '1.4.0' });
    expect(search.complete).toBe(true);
    expect(search.runs.map((run) => run.version)).toEqual(['1.4.0']);
    expect(search.recordsRead).toBe(15);

    const human = printed();
    expect(
      await runPublicationRunsRead({
        args: ['--root', root, '--version', '1.4.0', '--format', 'human'],
        write: human.write,
      }),
    ).toBe(0);
    expect(human.lines()).toContain('searched all 15 record(s)');
  });

  test('a run found on a later page is whole, not the half the first page saw', async () => {
    /* The stages of one run straddle a page boundary; the later fold is the one
     * that has them all, and keeping the earlier would report it still running. */
    const root = await ledger(['1.0.0']);
    const search = await findPublicationRuns({ root, version: '1.0.0', maxRecords: 2 });
    expect(search.complete).toBe(false);
    const whole = await findPublicationRuns({ root, version: '1.0.0' });
    expect(whole.runs[0]?.state).toBe('verified');
    expect(whole.runs[0]?.stages).toHaveLength(3);
  });

  test('not found is refused as an answer when the search hit its bound', async () => {
    /*
     * The important half of the fix. An empty result from a bounded read is "not
     * in the part that was read", and printing it as "not found" is the sentence
     * that went to another project and was wrong. The command answers `2` — the
     * vocabulary's third outcome — rather than the `0` that means measured.
     */
    const root = await ledger(['1.0.0', '1.1.0', '1.2.0']);
    const search = await findPublicationRuns({ root, version: '9.9.9', maxRecords: 3 });
    expect(search.runs).toEqual([]);
    expect(search.complete).toBe(false);
    const human = printed();
    expect(
      await runPublicationRunsRead({
        args: ['--root', root, '--version', '9.9.9', '--limit', '3', '--format', 'human'],
        write: human.write,
      }),
    ).toBe(2);
    expect(human.lines()).toContain('answers nothing about the rest of the ledger');
    expect(human.lines()).not.toContain('anywhere in the ledger');
  });

  test('absent from the whole ledger is said as such, with what was searched', async () => {
    const root = await ledger(['1.0.0']);
    const human = printed();
    expect(
      await runPublicationRunsRead({
        args: ['--root', root, '--version', '9.9.9', '--format', 'human'],
        write: human.write,
      }),
    ).toBe(0);
    expect(human.lines()).toBe(
      'no run matching version 9.9.9 anywhere in the ledger — searched all 3 record(s)',
    );
  });
});

/**
 * A poll at the head answers without folding anything, and answers the same page.
 *
 * Measured on a development node, 2026-09-29: a consumer polled with its last
 * cursor every fifteen seconds and got 128 bytes back for 0.47 s of CPU. The
 * answer that nothing follows the cursor is now read from the journal's tail
 * alone; what it must not do is differ from the page the full read gives.
 */
describe('an empty read at the head of the ledger', () => {
  async function read(root: string, args: string[]): Promise<string> {
    const out = printed();
    expect(
      await runPublicationRunsRead({ args: ['--root', root, ...args], write: out.write }),
    ).toBe(0);
    return out.lines();
  }

  test('is the page the full read returns, byte for byte, with default v2 and explicit --schema v2', async () => {
    const root = await ledger(['1.0.0']);
    const defaultPage = JSON.parse(await read(root, []));
    expect(defaultPage.schema).toBe('publication-runs/v2');
    const head = String(defaultPage.nextCursor);
    const fastDefault = await read(root, [
      '--cursor',
      head,
      '--limit',
      '50',
      '--format',
      'json',
    ]);
    const fastExplicit = await read(root, [
      '--cursor',
      head,
      '--limit',
      '50',
      '--format',
      'json',
      '--schema',
      'v2',
    ]);
    const full = await readPublicationRuns({ root, cursor: head, limit: 50 });
    expect(fastDefault).toBe(JSON.stringify(full));
    expect(fastExplicit).toBe(JSON.stringify(full));
    expect(JSON.parse(fastDefault)).toMatchObject({
      schema: 'publication-runs/v2',
      runs: [],
      recordsRead: 0,
      complete: true,
    });
  });

  test('refuses --schema v1 naming 0.291.0', async () => {
    const root = await ledger(['1.0.0']);
    await expect(
      runPublicationRunsRead({
        args: ['--root', root, '--schema', 'v1'],
        write: () => {},
      }),
    ).rejects.toThrow(/0\.291\.0/);
  });

  test('a node that never published answers the first read the same way', async () => {
    const root = await tempRoot('devkit-ledger-empty-');
    const fast = await read(root, ['--limit', '50', '--format', 'json']);
    expect(fast).toBe(JSON.stringify(await readPublicationRuns({ root, limit: 50 })));
    expect(JSON.parse(fast)).toMatchObject({
      schema: 'publication-runs/v2',
      runs: [],
      nextCursor: null,
      complete: true,
    });
  });

  test('a verified cursor with records after it folds them on v2 by default', async () => {
    const root = await ledger(['1.0.0', '1.1.0']);
    const first = JSON.parse(await read(root, ['--limit', '3', '--format', 'json']));
    expect(first.schema).toBe('publication-runs/v2');
    const page = JSON.parse(
      await read(root, ['--cursor', first.nextCursor, '--format', 'json']),
    );
    expect(page.recordsRead).toBe(3);
    expect(page.runs.map((run: { version: string }) => run.version)).toEqual(['1.1.0']);
    expect(page.schema).toBe('publication-runs/v2');
    expect(page.nextCursor).toMatch(/^v2-00000000000000000006-[0-9a-f]{64}$/);
    expect(Object.keys(page.runs[0].stages[0]).sort()).toEqual([
      'durationMs',
      'eventId',
      'occurredAt',
      'ownerCursor',
      'stage',
      'state',
      'transitionOrdinal',
    ]);
  });

  test('a cursor retention passed is still refused as expired', async () => {
    const root = await ledger(['1.0.0', '1.1.0']);
    const first = JSON.parse(await read(root, ['--limit', '1', '--format', 'json']));
    await compactObservationJournal({ runtimeRoot: root, retain: 2 });
    const page = JSON.parse(
      await read(root, ['--cursor', first.nextCursor, '--format', 'json']),
    );
    expect(page.schema).toBe('publication-runs/v2');
    expect(page.status).toBe('expired-cursor');
  });

  test('an unverified position and a replaced record are never the confirmed head', async () => {
    const root = await ledger(['1.0.0']);
    const initial = await readPublicationRuns({ root, strict: true });
    if (initial.status !== 'ok' || initial.nextCursor === null)
      throw new Error('The original journal must have a confirmed head');
    const cursor = initial.nextCursor;
    const ownerCursor = 'v1-00000000000000000003';
    expect(initial.runs[0]?.stages.at(-1)).toMatchObject({
      ownerCursor,
      transitionOrdinal: 2,
      eventId: expect.stringMatching(/^release-publication-[0-9a-f]{64}$/),
    });
    expect(await readPublicationRuns({ root, cursor: ownerCursor })).toMatchObject({
      status: 'cursor-reset',
      reason: 'unverified-cursor',
    });

    const restored = await tempRoot('devkit-ledger-restored-');
    await cp(root, restored, { recursive: true });
    expect(await readPublicationRuns({ root: restored, cursor })).toMatchObject({
      status: 'ok',
      nextCursor: cursor,
      recordsRead: 0,
      complete: true,
    });
    const recordFile = path.join(roots(restored).entries, `${ownerCursor}.json`);
    const original = JSON.parse(await readFile(recordFile, 'utf8'));
    await writeFile(
      recordFile,
      JSON.stringify({ ...original, restoredField: 'changed' }),
    );
    const replaced = await readPublicationRuns({ root: restored, cursor });
    expect(replaced).toMatchObject({ status: 'cursor-reset', reason: 'anchor-changed' });
    expect(await read(restored, ['--cursor', cursor, '--schema', 'v2'])).toBe(
      JSON.stringify(replaced),
    );

    await unlink(recordFile);
    expect(await readPublicationRuns({ root: restored, cursor })).toMatchObject({
      status: 'cursor-reset',
      reason: 'ahead-of-head',
      headCursor: 'v1-00000000000000000002',
    });
    const empty = await tempRoot('devkit-ledger-lost-');
    expect(await readPublicationRuns({ root: empty, cursor })).toMatchObject({
      status: 'cursor-reset',
      reason: 'ahead-of-head',
      headCursor: null,
    });
    expect(
      JSON.parse(await read(root, ['--cursor', 'v1-00000000009999999999'])),
    ).toMatchObject({
      schema: 'publication-runs/v2',
      status: 'cursor-reset',
      reason: 'ahead-of-head',
    });
    await compactObservationJournal({ runtimeRoot: root, retain: 0 });
    expect(await readPublicationRuns({ root, cursor })).toMatchObject({
      status: 'expired-cursor',
      firstAvailableCursor: null,
    });
  });

  test('replacement of the anchor during an open page refuses the continuation', async () => {
    const root = await ledger(['1.0.0']);
    const first = await readPublicationRuns({ root, limit: 1, strict: true });
    if (first.status !== 'ok' || first.nextCursor === null)
      throw new Error('The first page must have a checkpoint');
    const file = path.join(roots(root).entries, 'v1-00000000000000000001.json');
    const original = JSON.parse(await readFile(file, 'utf8'));
    const opened = await openPublicationTail({ root, cursor: first.nextCursor });
    expect(opened.status).toBe('ok');
    const replacement = `${file}.restored`;
    await writeFile(
      replacement,
      JSON.stringify({ ...original, restoredField: 'edited' }),
    );
    await rename(replacement, file);
    expect(await readPublicationRunsFromTail(opened, true)).toMatchObject({
      status: 'cursor-reset',
      reason: 'anchor-changed',
    });
  });

  test('a page read from a replaced directory view is retried with its original anchor', async () => {
    const root = await ledger(['1.0.0']);
    const first = await readPublicationRuns({ root, limit: 1, strict: true });
    if (first.status !== 'ok' || first.nextCursor === null)
      throw new Error('The first page must have a checkpoint');
    const opened = await openPublicationTail({ root, cursor: first.nextCursor });
    if (opened.status !== 'ok') throw new Error('The original anchor must be valid');
    for (const cursor of ['v1-00000000000000000002', 'v1-00000000000000000003']) {
      const file = path.join(roots(root).entries, `${cursor}.json`);
      const record = JSON.parse(await readFile(file, 'utf8'));
      record.payload.detail = 'restored';
      const replacement = `${file}.restored`;
      await writeFile(replacement, JSON.stringify(record));
      await rename(replacement, file);
    }
    expect(await publicationTailRefusal(opened)).toMatchObject({
      status: 'cursor-reset',
      reason: 'journal-changed',
    });
    const page = await readPublicationRunsFromTail(opened, true);
    if (page.status !== 'ok')
      throw new Error('Expected a fresh page after atomic replacement');
    expect(page.runs[0]?.stages.map((stage) => stage.detail)).toEqual([
      'restored',
      'restored',
    ]);
  });

  test('a record appended beside an open checkpoint triggers journal-changed and bare position cursors reset', async () => {
    const root = await ledger(['1.0.0']);
    expect(
      await openPublicationTail({ root, cursor: 'v1-00000000000000000002' }),
    ).toMatchObject({
      status: 'cursor-reset',
      reason: 'unverified-cursor',
    });
    const first = await readPublicationRuns({ root, limit: 2, strict: true });
    if (first.status !== 'ok' || first.nextCursor === null)
      throw new Error('The checkpoint must open');
    const checkpointed = await openPublicationTail({ root, cursor: first.nextCursor });
    if (checkpointed.status !== 'ok') throw new Error('The checkpoint must open');
    await ledger(['2.0.0']).then(async (other) => {
      const record = path.join(roots(other).entries, 'v1-00000000000000000001.json');
      await cp(record, path.join(roots(root).entries, 'v1-00000000000000000004.json'));
    });
    expect(await publicationTailRefusal(checkpointed)).toMatchObject({
      status: 'cursor-reset',
      reason: 'journal-changed',
    });
  });

  test('the checkpoint hashes the raw source before the schema projects it', async () => {
    const root = await ledger(['1.0.0']);
    const file = path.join(roots(root).entries, 'v1-00000000000000000003.json');
    const original = (await readFile(file, 'utf8')).trim();
    await writeFile(file, `{"__proto__":{"source":"historical"},${original.slice(1)}`);
    const page = await readPublicationRuns({ root, strict: true });
    if (page.status !== 'ok' || page.nextCursor === null)
      throw new Error('Expected a checkpoint');
    expect(
      await readPublicationRuns({ root, cursor: page.nextCursor, strict: true }),
    ).toMatchObject({
      status: 'ok',
      recordsRead: 0,
      complete: true,
    });
  });

  test('a page with only a different event type still confirms its new physical position', async () => {
    const root = await ledger(['1.0.0']);
    const first = await readPublicationRuns({ root, strict: true });
    if (first.status !== 'ok' || first.nextCursor === null)
      throw new Error('Expected a checkpoint');
    const run = first.runs[0];
    if (!run) throw new Error('Expected a publication');
    await appendObservationEvent(root, {
      eventId: 'another-event',
      eventType: 'another.event/v1',
      occurredAt: run.updatedAt,
      invocationId: run.invocationId,
      observation: run.identity,
      attemptId: null,
      sha: run.sha,
      payload: {},
    });
    const next = await readPublicationRuns({
      root,
      cursor: first.nextCursor,
      strict: true,
    });
    if (next.status !== 'ok' || next.nextCursor === null)
      throw new Error('Expected a resumed checkpoint');
    expect(next.runs).toEqual([]);
    expect(next.recordsRead).toBe(1);
    expect(next.nextCursor).not.toBe(first.nextCursor);
    expect(
      await readPublicationRuns({ root, cursor: next.nextCursor, strict: true }),
    ).toMatchObject({
      status: 'ok',
      recordsRead: 0,
      complete: true,
    });
  });

  testRequiring(Bun.which('mkfifo') ? null : 'mkfifo is available')(
    'a retained record or retention marker which is a pipe refuses immediately',
    async () => {
      const root = await ledger(['1.0.0']);
      const layout = roots(root);
      const record = path.join(layout.entries, 'v1-00000000000000000001.json');
      await unlink(record);
      await requireProcess(['mkfifo', record], root);
      await expect(readPublicationRuns({ root, strict: true })).rejects.toThrow(
        'Publication journal record is unreadable: v1-00000000000000000001',
      );
      await requireProcess(['mkfifo', layout.retention], root);
      await expect(readPublicationRuns({ root, strict: true })).rejects.toThrow(
        'Bounded origin file is invalid',
      );
    },
    5_000,
  );
});
