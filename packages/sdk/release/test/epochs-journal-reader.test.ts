import { describe, expect, test } from 'bun:test';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdJournalReader } from '../src/epochs/journal-reader.ts';
import { readEpochWindow } from '../src/epochs/window.ts';
import type { EpochSourceSpec } from '../src/epochs/window-contract.ts';

const tempRoot = temporaryRoots();

const EPOCH_START = '2026-12-13T00:00:00.000Z';
const WINDOW_FROM = '2026-12-13T06:00:00.000Z';
const TO = '2026-12-13T12:00:00.000Z';
const NS = 'devkit-0123456789abcdef01234567';
const FAKE_BOOT_ID = 'b'.repeat(32);
const FAKE_SEQNUM_ID = 'a'.repeat(32);
const FAKE_MACHINE_ID = 'c'.repeat(32);

function entryJson(fields: {
  message: string | number[] | null;
  atIso: string;
  priority?: string;
  transport?: string;
}): string {
  const usec = String(BigInt(Date.parse(fields.atIso)) * 1_000n);
  return JSON.stringify({
    __CURSOR: `s=${FAKE_SEQNUM_ID};i=1;t=${usec}`,
    __REALTIME_TIMESTAMP: usec,
    __MONOTONIC_TIMESTAMP: '739830507767',
    _BOOT_ID: FAKE_BOOT_ID,
    __SEQNUM_ID: FAKE_SEQNUM_ID,
    __SEQNUM: '1',
    _TRANSPORT: fields.transport ?? 'stdout',
    PRIORITY: fields.priority ?? '6',
    MESSAGE: fields.message,
  });
}

async function fakeJournalctl(scriptBody: string): Promise<{
  executable: string;
  argsFile: string;
}> {
  const dir = await tempRoot('epochs-journalctl-');
  const argsFile = path.join(dir, 'args.json');
  const executable = path.join(dir, 'journalctl');
  await writeFile(
    executable,
    `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
${scriptBody}
`,
  );
  await chmod(executable, 0o755);
  return { executable, argsFile };
}

describe('systemd journal reader for epoch windows', () => {
  test('streams journal namespace entries via runFiniteCommand, parses ts/multiline/bytes/priority, and computes daysClean', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 48; i += 1) {
      lines.push(
        entryJson({
          atIso: `2026-12-13T08:00:${String(i).padStart(2, '0')}.100Z`,
          message: JSON.stringify({
            ts: `2026-12-13T08:00:${String(i).padStart(2, '0')}.100Z`,
            level: 'error',
            msg: `EACCES permission denied reading /var/lib/media/file-${i}.ogg`,
            err: { name: 'Error', code: 'EACCES' },
          }),
        }),
      );
    }
    // Multiline stack trace inside a single MESSAGE without an application stamp uses __REALTIME_TIMESTAMP.
    lines.push(
      entryJson({
        atIso: '2026-12-13T09:00:00.000Z',
        message: 'Error: worker crashed\n    at pump (/srv/app/worker.ts:42:7)',
      }),
    );
    // Byte-array MESSAGE with PRIORITY=4 (systemd warning) elevates plain text to warn on err stream.
    lines.push(
      entryJson({
        atIso: '2026-12-13T09:30:00.000Z',
        priority: '4',
        transport: 'journal',
        message: [...Buffer.from("Failed with result 'exit-code'", 'utf8')],
      }),
    );
    // Empty PRIORITY string must map to out (info), never syslog level 0 (err).
    lines.push(
      entryJson({
        atIso: '2026-12-13T09:30:30.000Z',
        priority: '',
        message: 'heartbeat with empty priority',
      }),
    );
    // Indented line after stream change (out -> err) must not attach to the preceding out record.
    lines.push(
      entryJson({
        atIso: '2026-12-13T09:31:00.000Z',
        priority: '6',
        message: 'normal info message',
      }),
    );
    lines.push(
      entryJson({
        atIso: '2026-12-13T09:31:01.000Z',
        priority: '3',
        message: '    at isolatedErrFrame (/srv/app/err.ts:9:1)',
      }),
    );

    const mock = await fakeJournalctl(
      `process.stdout.write(${JSON.stringify(`${lines.join('\n')}\n`)});`,
    );
    const source: EpochSourceSpec = {
      id: 'sample-backend.service',
      kind: 'app',
      files: [],
      journal: { unit: 'sample-backend.service', namespace: NS },
    };
    const result = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      sources: [source],
      readJournal: createSystemdJournalReader({ journalctl: mock.executable }),
    });

    const args = JSON.parse(await readFile(mock.argsFile, 'utf8'));
    expect(args).toEqual([
      `--namespace=${NS}`,
      '--unit',
      'sample-backend.service',
      '--since',
      '2026-12-13 00:00:00.000000 UTC',
      '--until',
      '2026-12-13 12:00:00.001000 UTC',
      '--no-pager',
      '--output=json',
      '--all',
      '--output-fields=MESSAGE,PRIORITY,_TRANSPORT',
    ]);

    expect(result.daysClean).toBe(0.1);
    expect(result.daysCleanUnknown).toBeNull();
    const backend = result.sources[0];
    expect(backend?.status).toBe('complete');
    expect(backend?.reasons).toEqual([]);
    expect(backend?.stats.recordsInWindow).toBe(53);
    expect(backend?.stats.untimestamped).toBe(0);
    expect(backend?.stats.unparsed).toBe(0);

    const eacces = backend?.signatures.find((row) => row.signature.includes('EACCES'));
    expect(eacces).toMatchObject({
      severity: 'error',
      countInWindow: 48,
      countInEpoch: 48,
      isNew: true,
    });
    const stacked = backend?.signatures.find((row) =>
      row.signature.includes('worker crashed @ at pump'),
    );
    expect(stacked?.severity).toBe('error');
    const systemdWarn = backend?.signatures.find((row) =>
      row.signature.includes('Failed with result <str>'),
    );
    expect(systemdWarn).toMatchObject({ severity: 'warn', streams: ['err'] });
    const emptyPriority = backend?.signatures.find((row) =>
      row.signature.includes('heartbeat with empty priority'),
    );
    expect(emptyPriority).toMatchObject({ severity: 'info', streams: ['out'] });
    const normalInfo = backend?.signatures.find((row) =>
      row.signature.includes('normal info message'),
    );
    expect(normalInfo?.signature).not.toContain('isolatedErrFrame');
  });

  test('empty journal namespace on stdout or stderr returns measured zero (complete), while default namespace exit 1 fails closed', async () => {
    const emptyStdoutMock = await fakeJournalctl(`
process.stdout.write('No journal files were found.\\n');
process.exit(1);
`);
    const emptyStderrMock = await fakeJournalctl(`
process.stderr.write('No journal files were found.\\n');
process.exit(1);
`);
    for (const mock of [emptyStdoutMock, emptyStderrMock]) {
      const namespaced = await readEpochWindow({
        epochStart: EPOCH_START,
        windowFrom: WINDOW_FROM,
        to: TO,
        sources: [
          {
            id: 'sample-web.service',
            kind: 'app',
            files: [],
            journal: { unit: 'sample-web.service', namespace: NS },
          },
        ],
        readJournal: createSystemdJournalReader({ journalctl: mock.executable }),
      });
      expect(namespaced.sources[0]?.status).toBe('complete');
      expect(namespaced.sources[0]?.reasons).toEqual([]);
      expect(namespaced.sources[0]?.stats.unparsed).toBe(0);
      expect(namespaced.daysClean).toBe(0.5);
    }

    const defaultNs = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      sources: [
        {
          id: 'default-unit.service',
          kind: 'app',
          files: [],
          journal: { unit: 'default-unit.service', namespace: null },
        },
      ],
      readJournal: createSystemdJournalReader({ journalctl: emptyStdoutMock.executable }),
    });
    expect(defaultNs.sources[0]?.status).toBe('unavailable');
    expect(defaultNs.sources[0]?.reasons).toEqual([
      { code: 'journal-unreadable', detail: 'journalctl exited 1' },
    ]);
    expect(defaultNs.daysClean).toBeNull();
  });

  test('real journalctl failures emit PII-safe tokens and pass assertNoRawPersonalData even with template units and machine-id paths in stderr', async () => {
    const failingMock = await fakeJournalctl(`
process.stderr.write('Failed to read /var/log/journal/${FAKE_MACHINE_ID}/system@abc.journal for systemd-journald@${NS}.service\\n');
process.exit(1);
`);
    const result = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      sources: [
        {
          id: 'broken.service',
          kind: 'app',
          files: [],
          journal: { unit: 'broken.service', namespace: NS },
        },
      ],
      readJournal: createSystemdJournalReader({ journalctl: failingMock.executable }),
    });
    expect(result.sources[0]?.status).toBe('unavailable');
    expect(result.sources[0]?.reasons).toEqual([
      { code: 'journal-unreadable', detail: 'journalctl exited 1' },
    ]);
    expect(result.daysClean).toBeNull();

    const missing = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      sources: [
        {
          id: 'missing.service',
          kind: 'app',
          files: [],
          journal: { unit: 'missing.service', namespace: NS },
        },
      ],
      readJournal: createSystemdJournalReader({
        journalctl: absentPath(
          await tempRoot('epochs-missing-'),
          'stitchdevkit-journalctl',
        ),
      }),
    });
    expect(missing.sources[0]?.status).toBe('unavailable');
    expect(missing.sources[0]?.reasons[0]?.code).toBe('journal-unreadable');
    expect(missing.sources[0]?.reasons[0]?.detail).toMatch(/^journalctl unavailable/);
    expect(missing.daysClean).toBeNull();
  });

  test('byte-budget aborts streaming journalctl mid-flight and marks the source partial', async () => {
    const row = entryJson({
      atIso: '2026-12-13T08:00:00.000Z',
      message: 'x'.repeat(200),
    });
    const streamingMock = await fakeJournalctl(`
for (let i = 0; i < 200; i += 1) {
  process.stdout.write(${JSON.stringify(`${row}\n`)});
}
await Bun.sleep(10_000);
`);
    const result = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      limits: { maxBytesPerSource: 2048, maxMillis: 15_000 },
      sources: [
        {
          id: 'loud.service',
          kind: 'app',
          files: [],
          journal: { unit: 'loud.service', namespace: NS },
        },
      ],
      readJournal: createSystemdJournalReader({ journalctl: streamingMock.executable }),
    });
    expect(result.sources[0]?.status).toBe('partial');
    expect(result.sources[0]?.reasons).toContainEqual({
      code: 'byte-budget',
      detail: 'byte-budget: journal stream not read in full',
    });
    expect(result.daysClean).toBeNull();
  });

  test('mid-flight time-budget and external abort report time-budget / aborted rather than budget-exhausted-before-start', async () => {
    const hungMock = await fakeJournalctl('await Bun.sleep(10_000);');
    const timedOut = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      limits: { maxMillis: 150 },
      sources: [
        {
          id: 'hung.service',
          kind: 'app',
          files: [],
          journal: { unit: 'hung.service', namespace: NS },
        },
      ],
      readJournal: createSystemdJournalReader({ journalctl: hungMock.executable }),
    });
    expect(timedOut.sources[0]?.status).toBe('unavailable');
    expect(timedOut.sources[0]?.reasons).toEqual([
      { code: 'time-budget', detail: 'time-budget: journal stream not read in full' },
    ]);
    expect(timedOut.daysClean).toBeNull();

    const controller = new AbortController();
    // sleeps: give the hanging fake journalctl subprocess time to start before triggering a mid-flight abort
    const timer = setTimeout(() => controller.abort(), 120);
    try {
      const aborted = await readEpochWindow({
        epochStart: EPOCH_START,
        windowFrom: WINDOW_FROM,
        to: TO,
        signal: controller.signal,
        limits: { maxMillis: 10_000 },
        sources: [
          {
            id: 'aborted-mid.service',
            kind: 'app',
            files: [],
            journal: { unit: 'aborted-mid.service', namespace: NS },
          },
        ],
        readJournal: createSystemdJournalReader({ journalctl: hungMock.executable }),
      });
      expect(aborted.sources[0]?.status).toBe('unavailable');
      expect(aborted.sources[0]?.reasons).toEqual([
        { code: 'aborted', detail: 'aborted: journal stream not read in full' },
      ]);
    } finally {
      clearTimeout(timer);
    }
  });

  test('pre-aborted signal marks journal source unavailable with budget-exhausted-before-start', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      signal: controller.signal,
      sources: [
        {
          id: 'aborted.service',
          kind: 'app',
          files: [],
          journal: { unit: 'aborted.service', namespace: NS },
        },
      ],
    });
    expect(result.sources[0]?.status).toBe('unavailable');
    expect(result.sources[0]?.reasons).toEqual([
      {
        code: 'budget-exhausted-before-start',
        detail: 'aborted: journal stream not read in full',
      },
    ]);
  });

  test('deferred unparsed lines before valid JSON or as the sole exit-0 output are counted as unparsed-records', async () => {
    const leadingGarbageMock = await fakeJournalctl(`
process.stdout.write(${JSON.stringify(`not-json-before-first\n${entryJson({ atIso: '2026-12-13T08:00:00.000Z', message: 'valid line' })}\n`)});
`);
    const leading = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      sources: [
        {
          id: 'leading-garbage.service',
          kind: 'app',
          files: [],
          journal: { unit: 'leading-garbage.service', namespace: NS },
        },
      ],
      readJournal: createSystemdJournalReader({
        journalctl: leadingGarbageMock.executable,
      }),
    });
    expect(leading.sources[0]?.status).toBe('partial');
    expect(leading.sources[0]?.stats.recordsInWindow).toBe(1);
    expect(leading.sources[0]?.stats.unparsed).toBe(1);
    expect(leading.sources[0]?.reasons.map((r) => r.code)).toContain('unparsed-records');
    expect(leading.daysClean).toBeNull();

    const onlyGarbageMock = await fakeJournalctl(`
process.stdout.write('only-garbage-line-1\\nonly-garbage-line-2\\n');
`);
    const onlyGarbage = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      sources: [
        {
          id: 'only-garbage.service',
          kind: 'app',
          files: [],
          journal: { unit: 'only-garbage.service', namespace: NS },
        },
      ],
      readJournal: createSystemdJournalReader({
        journalctl: onlyGarbageMock.executable,
      }),
    });
    expect(onlyGarbage.sources[0]?.status).toBe('partial');
    expect(onlyGarbage.sources[0]?.stats.unparsed).toBe(2);
    expect(onlyGarbage.sources[0]?.reasons.map((r) => r.code)).toContain(
      'unparsed-records',
    );
    expect(onlyGarbage.daysClean).toBeNull();
  });

  test('enforces maxLineBytes on decoded MESSAGE despite JSON envelope and counts malformed JSON or null MESSAGE as unparsed', async () => {
    const lines = [
      '-- No entries --',
      entryJson({
        atIso: '2026-12-13T08:00:00.000Z',
        message: 'short valid message under 100 bytes',
      }),
      entryJson({
        atIso: '2026-12-13T08:01:00.000Z',
        message: 'oversized '.repeat(15),
      }),
      'not-json-at-all',
      entryJson({
        atIso: '2026-12-13T08:02:00.000Z',
        message: null,
      }),
    ];
    const mock = await fakeJournalctl(
      `process.stdout.write(${JSON.stringify(`${lines.join('\n')}\n`)});`,
    );
    const result = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: WINDOW_FROM,
      to: TO,
      limits: { maxLineBytes: 100 },
      sources: [
        {
          id: 'mixed.service',
          kind: 'app',
          files: [],
          journal: { unit: 'mixed.service', namespace: NS },
        },
      ],
      readJournal: createSystemdJournalReader({ journalctl: mock.executable }),
    });
    const source = result.sources[0];
    expect(source?.status).toBe('partial');
    expect(source?.stats.recordsInWindow).toBe(1);
    expect(source?.stats.oversizedLines).toBe(1);
    expect(source?.stats.unparsed).toBe(2);
    expect(source?.reasons.map((r) => r.code)).toContain('unparsed-records');
    expect(source?.reasons.map((r) => r.code)).toContain('oversized-lines');
    expect(result.daysClean).toBeNull();
  });

  test('rejects invalid EpochSourceSpec combining journal with non-app kind or file paths', async () => {
    await expect(
      readEpochWindow({
        epochStart: EPOCH_START,
        windowFrom: WINDOW_FROM,
        to: TO,
        sources: [
          {
            id: 'bad.service',
            kind: 'nginx-access',
            files: [],
            journal: { unit: 'bad.service', namespace: NS },
          },
        ],
      }),
    ).rejects.toThrow();

    await expect(
      readEpochWindow({
        epochStart: EPOCH_START,
        windowFrom: WINDOW_FROM,
        to: TO,
        sources: [
          {
            id: 'bad-files.service',
            kind: 'app',
            files: ['/tmp/a.log'],
            journal: { unit: 'bad-files.service', namespace: NS },
          },
        ],
      }),
    ).rejects.toThrow();
  });
});
