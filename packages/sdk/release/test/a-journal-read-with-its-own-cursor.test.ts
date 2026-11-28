import { describe, expect, test } from 'bun:test';
import type { RuntimeTarget } from '../src/contract/runtime-owner.ts';
import { createSystemdRuntimeAdapter } from '../src/runtime/driver/systemd-driver.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

const target: Extract<RuntimeTarget, { kind: 'systemd' }> = {
  kind: 'systemd',
  domain: 'system',
  osUid: null,
  unit: 'fixture-api.service',
};

const entry = (cursor: string, message: string) =>
  JSON.stringify({ __CURSOR: cursor, MESSAGE: message, PRIORITY: '6' });

/** A journal that answers the way `journalctl -o json` does, and records the asking. */
function adapter(input: {
  pages?: { exitCode?: number; stdout: string; stderr?: string }[];
  seen?: string[][];
}) {
  let call = 0;
  return createSystemdRuntimeAdapter({
    nodeId: 'node-alpha',
    bootId: async () => 'b'.repeat(64),
    journalctl: '/usr/bin/journalctl',
    command: hostCommandStub(async (request) => {
      input.seen?.push([...(request.args ?? [])]);
      const page = input.pages?.[call] ?? { stdout: '' };
      call += 1;
      return {
        exitCode: page.exitCode ?? 0,
        stdout: page.stdout,
        stderr: page.stderr ?? '',
      };
    }),
  });
}

function read(
  input: Parameters<typeof adapter>[0],
  request: {
    stream?: 'out' | 'err' | 'combined';
    after?: string;
    maxBytes?: number;
    maxLines?: number;
    secrets?: string[];
  } = {},
) {
  const reader = adapter(input).readLog;
  if (!reader) throw new Error('the systemd adapter must read its own journal');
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

describe('a unit journal read with the journal’s own cursor', () => {
  test('a page carries the lines and a cursor that continues from them', async () => {
    const seen: string[][] = [];
    const first = await read({
      seen,
      pages: [
        {
          stdout: `${entry('s=1;i=1', 'first line')}\n${entry('s=1;i=2', 'second line')}\n`,
        },
        { stdout: `${entry('s=1;i=9', 'newest line')}\n` },
      ],
    });
    if (first.status !== 'live') throw new Error('expected a live page');
    expect(first.lines).toEqual(['first line', 'second line']);
    expect(first.stream).toBe('combined');
    /* Opaque outward, and the journal's own string inside. */
    expect(first.cursor.startsWith('jl1_')).toBe(true);
    expect(Buffer.from(first.cursor.slice(4), 'base64url').toString()).toContain(
      's=1;i=2',
    );
    /* The tail is asked separately, because the page may have stopped at a ceiling. */
    expect(Buffer.from(first.tailCursor.slice(4), 'base64url').toString()).toContain(
      's=1;i=9',
    );
    expect(seen[0]).toEqual([
      '--system',
      '--unit',
      'fixture-api.service',
      '--output',
      'json',
      '--no-pager',
      '--lines',
      '100',
    ]);

    /* And the next page is asked from that cursor, not from a byte offset. */
    const next = await read(
      {
        seen,
        pages: [{ stdout: `${entry('s=1;i=3', 'third line')}\n` }, { stdout: '' }],
      },
      { after: first.cursor },
    );
    if (next.status !== 'live') throw new Error('expected a live page');
    expect(next.lines).toEqual(['third line']);
    expect(seen[2]).toContain('--after-cursor');
    expect(seen[2]).toContain('s=1;i=2');
  });

  /*
   * The rotation case of this kind. `journalctl --vacuum-*` and `SystemMaxUse`
   * discard old entries, so a cursor a reader holds stops existing — and answering
   * "no new lines" would describe a quiet service when the service was not quiet.
   */
  test('a cursor the journal will not seek to answers truncated with a usable one', async () => {
    const slice = await read(
      {
        pages: [
          {
            exitCode: 1,
            stdout: '',
            stderr: 'Failed to seek to cursor: Invalid argument',
          },
          { stdout: `${entry('s=2;i=40', 'oldest surviving line')}\n` },
        ],
      },
      {
        after: `jl1_${Buffer.from(JSON.stringify({ journal: 's=1;i=2' })).toString('base64url')}`,
      },
    );
    expect(slice.status).toBe('truncated');
    if (slice.status !== 'truncated') throw new Error('expected a truncated page');
    expect(slice.reason).toContain('no longer holds this cursor');
    expect(
      Buffer.from(slice.firstAvailableCursor.slice(4), 'base64url').toString(),
    ).toContain('s=2;i=40');
  });

  test('a foreign cursor does not read anything, and offers where to start', async () => {
    const slice = await read(
      { pages: [{ stdout: `${entry('s=3;i=1', 'oldest line')}\n` }] },
      { after: 'tl1_a-file-cursor-from-another-kind' },
    );
    expect(slice.status).toBe('truncated');
    if (slice.status !== 'truncated') throw new Error('expected a truncated page');
    expect(slice.reason).toContain('does not belong');
  });

  test('out and err are refused by name, because the journal keeps one stream', async () => {
    const slice = await read({}, { stream: 'err' });
    expect(slice.status).toBe('unsupported');
    if (slice.status !== 'unsupported') throw new Error('expected a refusal');
    expect(slice.reason).toContain('one journal');
    expect(slice.availableStreams).toEqual(['combined']);
  });

  test('a secret in the journal does not reach the page, and the counts say so', async () => {
    const slice = await read(
      {
        pages: [
          { stdout: `${entry('s=4;i=1', 'calling with token abcd-secret-1234')}\n` },
          { stdout: '' },
        ],
      },
      { secrets: ['abcd-secret-1234'] },
    );
    if (slice.status !== 'live') throw new Error('expected a live page');
    expect(slice.lines[0]).not.toContain('abcd-secret-1234');
    expect(slice.redaction).toEqual({ declaredNames: 1, appliedValues: 1 });
  });

  test('an empty journal answers as itself rather than as a failure', async () => {
    const slice = await read({ pages: [{ stdout: '' }] });
    if (slice.status !== 'live') throw new Error('expected a live page');
    expect(slice.lines).toEqual([]);
    expect(slice.byteLength).toBe(0);
  });

  /* The ceiling stops the page, and the cursor stops with it rather than running on. */
  test('a byte ceiling stops the page at a line boundary and keeps the cursor with it', async () => {
    const slice = await read(
      {
        pages: [
          {
            stdout: `${entry('s=5;i=1', 'kept')}\n${entry('s=5;i=2', 'x'.repeat(200))}\n`,
          },
          { stdout: `${entry('s=5;i=2', 'x'.repeat(200))}\n` },
        ],
      },
      { maxBytes: 32 },
    );
    if (slice.status !== 'live') throw new Error('expected a live page');
    expect(slice.lines).toEqual(['kept']);
    expect(Buffer.from(slice.cursor.slice(4), 'base64url').toString()).toContain(
      's=5;i=1',
    );
  });
});
