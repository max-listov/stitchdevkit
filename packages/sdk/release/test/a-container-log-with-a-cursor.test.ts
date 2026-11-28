import { describe, expect, test } from 'bun:test';
import type { RuntimeTarget } from '../src/contract/runtime-owner.ts';
import { createContainerRuntimeAdapter } from '../src/runtime/driver/container-driver.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

const target: Extract<RuntimeTarget, { kind: 'container' }> = {
  kind: 'container',
  engine: 'docker',
  managerScope: 'default',
  containerId: 'fixture-api',
};

type Record = { at: string; stream: 'out' | 'err'; text: string };

/**
 * An engine that answers the way the measured one does.
 *
 * Two of its properties are the reason it is a fixture and not a mock returning a
 * fixed page. `--since` is INCLUSIVE — measured on a real container, asking from the
 * 25th line's stamp returns the 25th line — so an implementation that trusts the flag
 * alone repeats its last line here and reddens. And the stamps are written the way
 * the engine writes them, with a fraction that may be short, so an ordering done on
 * raw text misplaces them.
 */
function engine(input: {
  records?: Record[];
  id?: string;
  driver?: string;
  inspectExit?: number;
  logsExit?: number;
  seen?: string[][];
}) {
  const records = input.records ?? [];
  return createContainerRuntimeAdapter({
    nodeId: 'node-alpha',
    bootId: async () => 'b'.repeat(64),
    command: hostCommandStub(async (request) => {
      input.seen?.push([...request.args]);
      if (request.args.includes('inspect'))
        return {
          exitCode: input.inspectExit ?? 0,
          stdout: `${input.id ?? 'container-one'} ${input.driver ?? 'json-file'}\n`,
          stderr: input.inspectExit ? 'No such object: fixture-api' : '',
        };
      if (input.logsExit)
        return { exitCode: input.logsExit, stdout: '', stderr: 'error from daemon' };
      const since = request.args.includes('--since')
        ? (request.args[request.args.indexOf('--since') + 1] ?? null)
        : null;
      const tailFlag = request.args.includes('--tail')
        ? Number(request.args[request.args.indexOf('--tail') + 1])
        : null;
      /* Inclusive, as measured: a record whose stamp equals `--since` is returned. */
      let selected = since === null ? records : records.filter((row) => row.at >= since);
      if (tailFlag !== null) selected = selected.slice(-tailFlag);
      const render = (stream: 'out' | 'err') =>
        selected
          .filter((row) => row.stream === stream)
          .map((row) => `${row.at} ${row.text}\n`)
          .join('');
      return { exitCode: 0, stdout: render('out'), stderr: render('err') };
    }),
  });
}

function read(
  fixture: Parameters<typeof engine>[0],
  request: {
    stream?: 'out' | 'err' | 'combined';
    after?: string;
    maxBytes?: number;
    maxLines?: number;
    secrets?: string[];
  } = {},
) {
  const reader = engine(fixture).readLog;
  if (!reader) throw new Error('the container adapter must read the engine’s log');
  return reader({
    target,
    stream: request.stream ?? 'combined',
    ...(request.after === undefined ? {} : { after: request.after }),
    maxBytes: request.maxBytes ?? 64 * 1024,
    maxLines: request.maxLines ?? 100,
    ...(request.secrets === undefined ? {} : { secrets: request.secrets }),
    signal: new AbortController().signal,
  });
}

const stamp = (nanos: string) => `2026-09-22T01:29:24.${nanos}Z`;
const history: Record[] = [
  { at: stamp('619620760'), stream: 'err', text: 'ERR line 1' },
  { at: stamp('619667019'), stream: 'err', text: 'ERR line 2' },
  { at: stamp('619844376'), stream: 'out', text: 'OUT line 1' },
  { at: stamp('619849644'), stream: 'out', text: 'OUT line 2' },
];

describe('a container log read with the engine’s own stamp', () => {
  test('a page carries the lines and a cursor that continues from them', async () => {
    const page = await read({ records: history });
    expect(page.status).toBe('live');
    if (page.status !== 'live') throw new Error(page.status);
    expect(page.lines).toEqual(['ERR line 1', 'ERR line 2', 'OUT line 1', 'OUT line 2']);
    expect(page.cursor.startsWith('cl1_')).toBe(true);
    expect(page.byteLength).toBe(44);
  });

  /*
   * The control the whole design turns on. `--since` returns the line it names, so
   * an implementation that stopped at the flag would answer "OUT line 2" here and
   * the reader would see the same event twice. A repeat is not the mirror image of
   * a gap: a gap is visible as a gap, a repeat is indistinguishable from news.
   */
  test('continuing from the last line repeats nothing', async () => {
    const first = await read({ records: history });
    if (first.status !== 'live') throw new Error(first.status);
    const next = await read({ records: history }, { after: first.cursor });
    if (next.status !== 'live') throw new Error(next.status);
    expect(next.lines).toEqual([]);
    expect(next.cursor).toBe(first.cursor);
  });

  test('a line written after the cursor is the only line delivered', async () => {
    const first = await read({ records: history });
    if (first.status !== 'live') throw new Error(first.status);
    const grown: Record[] = [
      ...history,
      { at: stamp('620100000'), stream: 'out', text: 'OUT line 3' },
    ];
    const next = await read({ records: grown }, { after: first.cursor });
    if (next.status !== 'live') throw new Error(next.status);
    expect(next.lines).toEqual(['OUT line 3']);
  });

  test('the channels are the two the engine splits and the file it merged them in', async () => {
    const out = await read({ records: history }, { stream: 'out' });
    const err = await read({ records: history }, { stream: 'err' });
    const combined = await read({ records: history }, { stream: 'combined' });
    if (out.status !== 'live' || err.status !== 'live' || combined.status !== 'live')
      throw new Error('every channel of a json-file container is readable');
    expect(out.lines).toEqual(['OUT line 1', 'OUT line 2']);
    expect(err.lines).toEqual(['ERR line 1', 'ERR line 2']);
    /* Stamp order, which on the measured subject put stderr ahead of stdout. */
    expect(combined.lines).toEqual([
      'ERR line 1',
      'ERR line 2',
      'OUT line 1',
      'OUT line 2',
    ]);
  });

  /*
   * The engine writes the fraction without its trailing zeros, so `…24.6198Z` and
   * `…24.619844376Z` are the same kind of stamp and order by value, not by text.
   * Compared as plain text the short one sorts after the long one and the line
   * lands at the end of the page it belongs in the middle of.
   */
  test('a stamp with a short fraction keeps its place in the order', async () => {
    const page = await read({
      records: [
        { at: stamp('619620760'), stream: 'err', text: 'first' },
        { at: '2026-09-22T01:29:24.6198Z', stream: 'out', text: 'middle' },
        { at: stamp('619849644'), stream: 'out', text: 'last' },
      ],
    });
    if (page.status !== 'live') throw new Error(page.status);
    expect(page.lines).toEqual(['first', 'middle', 'last']);
  });

  test('a recreated container answers truncated rather than silence', async () => {
    const first = await read({ records: history, id: 'container-one' });
    if (first.status !== 'live') throw new Error(first.status);
    const next = await read(
      {
        records: [{ at: stamp('700000000'), stream: 'out', text: 'fresh' }],
        id: 'container-two',
      },
      { after: first.cursor },
    );
    expect(next.status).toBe('truncated');
    if (next.status !== 'truncated') throw new Error(next.status);
    expect(next.reason).toContain('recreated');
    expect(next.firstAvailableCursor.startsWith('cl1_')).toBe(true);
  });

  test('a cursor from another reader is truncated, not silently accepted', async () => {
    const next = await read({ records: history }, { after: 'jl1_something-else' });
    expect(next.status).toBe('truncated');
  });

  test('a driver that was never measured is unsupported by name', async () => {
    const page = await read({ records: history, driver: 'journald' });
    expect(page.status).toBe('unsupported');
    if (page.status !== 'unsupported') throw new Error(page.status);
    expect(page.reason).toContain('journald');
    expect(page.reason).toContain('json-file');
  });

  test('a container the engine cannot inspect is not-found, not empty', async () => {
    const page = await read({ inspectExit: 1 });
    expect(page.status).toBe('not-found');
  });

  test('the tail cursor is the end of the file, not the end of one channel', async () => {
    /* The last record is on `err`; an `out` reader still gets a usable tail. */
    const page = await read(
      {
        records: [
          ...history,
          { at: stamp('620500000'), stream: 'err', text: 'ERR line 3' },
        ],
      },
      { stream: 'out' },
    );
    if (page.status !== 'live') throw new Error(page.status);
    const after = await read(
      {
        records: [
          ...history,
          { at: stamp('620500000'), stream: 'err', text: 'ERR line 3' },
        ],
      },
      { stream: 'out', after: page.tailCursor },
    );
    expect(after.status).toBe('live');
    if (after.status !== 'live') throw new Error(after.status);
    expect(after.lines).toEqual([]);
  });

  test('a declared secret is removed from the page and counted', async () => {
    const page = await read(
      {
        records: [
          { at: stamp('619620760'), stream: 'out', text: 'token=s3cr3t-value done' },
        ],
      },
      { secrets: ['s3cr3t-value'] },
    );
    if (page.status !== 'live') throw new Error(page.status);
    expect(page.lines[0]).not.toContain('s3cr3t-value');
    expect(page.redaction).toEqual({ declaredNames: 1, appliedValues: 1 });
  });

  test('the byte ceiling stops the page and the cursor stops with it', async () => {
    const page = await read({ records: history }, { maxBytes: 24 });
    if (page.status !== 'live') throw new Error(page.status);
    expect(page.lines).toEqual(['ERR line 1', 'ERR line 2']);
    expect(page.byteLength).toBe(22);
    const next = await read({ records: history }, { after: page.cursor });
    if (next.status !== 'live') throw new Error(next.status);
    expect(next.lines).toEqual(['OUT line 1', 'OUT line 2']);
  });
});
