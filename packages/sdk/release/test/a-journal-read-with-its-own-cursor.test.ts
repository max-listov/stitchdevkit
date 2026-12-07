import { describe, expect, test } from 'bun:test';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { RuntimeTarget } from '../src/contract/runtime-owner.ts';
import { createSystemdRuntimeAdapter } from '../src/runtime/driver/systemd-driver.ts';
import { encodeSystemdAbsolutePath } from '../src/supervisor/systemd-unit-values.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

const tempRoot = temporaryRoots();

const target: Extract<RuntimeTarget, { kind: 'systemd' }> = {
  kind: 'systemd',
  domain: 'system',
  osUid: null,
  unit: 'fixture-api.service',
};

const entry = (cursor: string, message: string) =>
  JSON.stringify({ __CURSOR: cursor, MESSAGE: message, PRIORITY: '6' });

/** A journal that answers the way `systemctl show`/`cat` + `journalctl -o json` do, and records the asking. */
function adapter(input: {
  unitConfig?: { exitCode?: number; stdout: string; stderr?: string };
  unitCat?: { exitCode?: number; stdout: string; stderr?: string };
  pages?: { exitCode?: number; stdout: string; stderr?: string }[];
  seen?: string[][];
  systemctlSeen?: string[][];
}) {
  let call = 0;
  return createSystemdRuntimeAdapter({
    nodeId: 'node-alpha',
    bootId: async () => 'b'.repeat(64),
    systemctl: '/usr/bin/systemctl',
    journalctl: '/usr/bin/journalctl',
    command: hostCommandStub(async (request) => {
      if (request.command === '/usr/bin/systemctl') {
        input.systemctlSeen?.push([...request.args]);
        const isCat = request.args.includes('cat');
        const reply = isCat
          ? (input.unitCat ?? {
              exitCode: 1,
              stdout: '',
              stderr: 'unexpected systemctl cat',
            })
          : (input.unitConfig ?? {
              exitCode: 0,
              stdout: 'LogNamespace=\nStandardOutput=journal\n',
              stderr: '',
            });
        return {
          exitCode: reply.exitCode ?? 0,
          stdout: reply.stdout,
          stderr: reply.stderr ?? '',
        };
      }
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
    declaredSecretNames?: number;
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
    ...(request.declaredSecretNames === undefined
      ? {}
      : { declaredSecretNames: request.declaredSecretNames }),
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

  test('passes --namespace when the unit declares LogNamespace', async () => {
    const seen: string[][] = [];
    const systemctlSeen: string[][] = [];
    const namespace = 'devkit-0123456789abcdef01234567';
    const first = await read({
      seen,
      systemctlSeen,
      unitConfig: {
        stdout: `LogNamespace=${namespace}\nStandardOutput=journal\n`,
      },
      pages: [
        { stdout: `${entry('s=6;i=1', 'namespaced line')}\n` },
        { stdout: `${entry('s=6;i=2', 'latest namespaced line')}\n` },
      ],
    });
    if (first.status !== 'live') throw new Error('expected a live namespaced page');
    expect(first.lines).toEqual(['namespaced line']);
    expect(systemctlSeen).toEqual([
      [
        '--system',
        'show',
        'fixture-api.service',
        '--property=LogNamespace,StandardOutput',
      ],
    ]);
    expect(seen[0]).toEqual([
      '--system',
      `--namespace=${namespace}`,
      '--unit',
      'fixture-api.service',
      '--output',
      'json',
      '--no-pager',
      '--lines',
      '100',
    ]);
    expect(seen[1]).toContain(`--namespace=${namespace}`);
  });

  test('delegates StandardOutput=append:/... and file:/... to target file log reader with redaction and cursor', async () => {
    const dir = await tempRoot('devkit-systemd-append-log-');
    const logFile = path.join(dir, 'combined.log');
    await writeFile(
      logFile,
      ['first old line', 'second secret=top-secret-42', 'third latest line'].join('\n') +
        '\n',
    );

    const seen: string[][] = [];
    const first = await read(
      {
        seen,
        unitConfig: {
          stdout: `LogNamespace=\nStandardOutput=append:${logFile}\n`,
        },
      },
      {
        maxLines: 2,
        secrets: ['top-secret-42'],
        declaredSecretNames: 2,
      },
    );
    expect(seen).toEqual([]);
    if (first.status !== 'live') throw new Error('expected a live file log slice');
    expect(first.stream).toBe('combined');
    expect(first.cursor.startsWith('tl1_')).toBe(true);
    expect(first.lines.length).toBe(2);
    expect(first.lines[0]).not.toContain('top-secret-42');
    expect(first.lines[1]).toBe('third latest line');
    expect(first.redaction).toEqual({ declaredNames: 2, appliedValues: 1 });

    await appendFile(logFile, 'fourth appended line\n');
    const next = await read(
      {
        seen,
        unitConfig: {
          stdout: `LogNamespace=\nStandardOutput=file:${logFile}\n`,
        },
      },
      { after: first.cursor },
    );
    expect(seen).toEqual([]);
    if (next.status !== 'live') throw new Error('expected a live follow-up file slice');
    expect(next.lines).toEqual(['fourth appended line']);
  });

  test('resolves bare StandardOutput=append/file/truncate via systemctl cat with drop-in precedence and path unescaping', async () => {
    const dir = await tempRoot('devkit-systemd-cat-log-');
    const nestedDir = path.join(dir, '100% app logs');
    await mkdir(nestedDir, { recursive: true });
    const logFile = path.join(nestedDir, 'combined.log');
    await writeFile(
      logFile,
      ['first base line', 'second token=secret-cat-99', 'third live line'].join('\n') +
        '\n',
    );
    const encodedPath = encodeSystemdAbsolutePath(logFile, 'StandardOutput');
    expect(encodedPath).toContain('%%');
    expect(encodedPath).toContain('\\x20');

    const unitCatText = [
      '# /etc/systemd/system/fixture-api.service',
      '[Unit]',
      'Description=Fixture API',
      '',
      '[Service]',
      'StandardOutput=file:/nonexistent/overridden-by-dropin.log',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
      '# /etc/systemd/system/fixture-api.service.d/10-logging.conf',
      '[Service]',
      `StandardOutput=append:${encodedPath}`,
      '',
      '# /etc/systemd/system/fixture-api.service.d/20-unit-only.conf',
      '[Unit]',
      'StandardOutput=file:/nonexistent/wrong-section.log',
    ].join('\n');

    const seen: string[][] = [];
    const systemctlSeen: string[][] = [];
    const first = await read(
      {
        seen,
        systemctlSeen,
        unitConfig: { stdout: 'LogNamespace=\nStandardOutput=append\n' },
        unitCat: { stdout: unitCatText },
      },
      {
        maxLines: 2,
        secrets: ['secret-cat-99'],
        declaredSecretNames: 1,
      },
    );
    expect(seen).toEqual([]);
    expect(systemctlSeen).toEqual([
      [
        '--system',
        'show',
        'fixture-api.service',
        '--property=LogNamespace,StandardOutput',
      ],
      ['--system', 'cat', 'fixture-api.service', '--no-pager'],
    ]);
    if (first.status !== 'live') throw new Error('expected a live file slice via cat');
    expect(first.stream).toBe('combined');
    expect(first.cursor.startsWith('tl1_')).toBe(true);
    expect(first.lines).toHaveLength(2);
    expect(first.lines[0]).not.toContain('secret-cat-99');
    expect(first.lines[1]).toBe('third live line');
    expect(first.redaction).toEqual({ declaredNames: 1, appliedValues: 1 });

    await appendFile(logFile, 'fourth file-mode line\n');
    const second = await read(
      {
        seen,
        unitConfig: { stdout: 'LogNamespace=\nStandardOutput=file\n' },
        unitCat: {
          stdout: `[Service]\nStandardOutput=file:${encodedPath}\n`,
        },
      },
      { after: first.cursor },
    );
    expect(seen).toEqual([]);
    if (second.status !== 'live') throw new Error('expected a live file-mode slice');
    expect(second.lines).toEqual(['fourth file-mode line']);

    await appendFile(logFile, 'fifth truncate-mode line\n');
    const third = await read(
      {
        seen,
        unitConfig: { stdout: 'LogNamespace=\nStandardOutput=truncate\n' },
        unitCat: {
          stdout: `[Service]\nStandardOutput=truncate:${encodedPath}\n`,
        },
      },
      { after: second.cursor },
    );
    expect(seen).toEqual([]);
    if (third.status !== 'live') throw new Error('expected a live truncate-mode slice');
    expect(third.lines).toEqual(['fifth truncate-mode line']);
  });

  test('fails closed as unsupported when bare StandardOutput=append/file/truncate cannot resolve an absolute path via systemctl cat', async () => {
    const cases: ReadonlyArray<{
      standardOutput: string;
      unitCat?: { exitCode?: number; stdout: string; stderr?: string };
      expectedReason: string;
    }> = [
      {
        standardOutput: 'append',
        unitCat: {
          exitCode: 1,
          stdout: '',
          stderr: 'No files found for fixture-api.service.',
        },
        expectedReason: 'No files found for fixture-api.service.',
      },
      {
        standardOutput: 'file',
        unitCat: {
          stdout:
            '[Unit]\nStandardOutput=file:/var/log/wrong-section.log\n[Service]\nExecStart=/usr/bin/true\n',
        },
        expectedReason: 'systemctl cat yielded no absolute log file path',
      },
      {
        standardOutput: 'truncate',
        unitCat: {
          stdout:
            '[Service]\nStandardOutput=truncate:/var/log/base.log\n[Service]\nStandardOutput=\n',
        },
        expectedReason: 'systemctl cat yielded no absolute log file path',
      },
      {
        standardOutput: 'append',
        unitCat: {
          stdout: '[Service]\nStandardOutput=append:/var/log/%n.log\n',
        },
        expectedReason: 'systemctl cat yielded no absolute log file path',
      },
      {
        standardOutput: 'append:relative/app.log',
        expectedReason: 'does not specify an absolute log file path',
      },
    ];
    for (const one of cases) {
      const seen: string[][] = [];
      const slice = await read({
        seen,
        unitConfig: { stdout: `LogNamespace=\nStandardOutput=${one.standardOutput}\n` },
        ...(one.unitCat ? { unitCat: one.unitCat } : {}),
      });
      expect(seen).toEqual([]);
      expect(slice.status).toBe('unsupported');
      if (slice.status !== 'unsupported') throw new Error('expected unsupported');
      expect(slice.reason).toContain(one.expectedReason);
    }
  });

  test('fails closed as unsupported when systemctl show cannot inspect unit logging', async () => {
    const seen: string[][] = [];
    const slice = await read({
      seen,
      unitConfig: {
        exitCode: 1,
        stdout: '',
        stderr: 'System has not been booted with systemd as init system',
      },
    });
    expect(seen).toEqual([]);
    expect(slice.status).toBe('unsupported');
    if (slice.status !== 'unsupported') throw new Error('expected unsupported');
    expect(slice.reason).toContain('systemd log configuration is unavailable');
    expect(slice.reason).toContain('System has not been booted');
  });
});
