import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { Actor } from '../../src/actor.ts';
import { ActorSchema } from '../../src/actor.ts';
import { UtcInstantSchema } from '../../src/wire-primitives.ts';
import type { AppsControlTarget } from '../src/apps-control/contract.ts';
import { appsControlJournal, auditedAppsControl } from '../src/apps-control/journal.ts';
import { createNodeEventIndexer } from '../src/node/events/indexer.ts';
import { createNodeEventJournal } from '../src/node/events/journal.ts';
import { sequencedJournal } from '../src/system/sequenced-journal.ts';

const tempRoot = temporaryRoots();
const OPERATOR: Actor = { kind: 'human', name: 'operator' };
const TARGET: AppsControlTarget = {
  kind: 'dev-stand',
  id: 'shop-dev',
  roles: ['api'],
  units: ['shop-dev-api.service'],
};
/* An SSH session's environment, as `sshd` gives it: client address, client port, server address, port. */
const OVER_SSH = { SSH_CONNECTION: '203.0.113.7 52114 198.51.100.2 22' };

test('a control request is journaled before it runs and again with its outcome, naming who asked and from where', async () => {
  const stateRoot = await tempRoot('devkit-apps-control-');
  const ran: string[] = [];
  const result = await auditedAppsControl(
    {
      stateRoot,
      action: 'stop',
      surface: 'apps-console',
      target: TARGET,
      actor: OPERATOR,
      env: OVER_SSH,
    },
    async () => {
      /* The request is on disk before anything is changed. */
      const before = await appsControlJournal(stateRoot).read();
      ran.push(
        before.status === 'ok' ? before.records.map((r) => r.phase).join(',') : 'none',
      );
      return { status: 'ok' };
    },
    () => ({ outcome: 'ok' }),
  );
  expect(result).toEqual({ status: 'ok' });
  expect(ran).toEqual(['requested']);

  const failing = auditedAppsControl(
    {
      stateRoot,
      action: 'remove',
      surface: 'devkit-dev',
      target: TARGET,
      actor: OPERATOR,
      env: {},
    },
    async () => {
      throw new Error('unit is foreign');
    },
    () => ({ outcome: 'ok' }),
  );
  await expect(failing).rejects.toThrow('unit is foreign');

  const read = await appsControlJournal(stateRoot).read();
  if (read.status !== 'ok') throw new Error(`journal ${read.status}`);
  expect(
    read.records.map((record) => [
      record.sequence,
      record.phase,
      record.action,
      record.surface,
      record.outcome,
      record.detail,
    ]),
  ).toEqual([
    [1, 'requested', 'stop', 'apps-console', null, null],
    [2, 'finished', 'stop', 'apps-console', 'ok', null],
    [3, 'requested', 'remove', 'devkit-dev', null, null],
    [4, 'finished', 'remove', 'devkit-dev', 'failed', 'unit is foreign'],
  ]);
  const [requested, finished] = read.records;
  expect(requested?.requestId).toBe(finished?.requestId ?? '');
  expect(requested?.actor).toEqual(OPERATOR);
  expect(requested?.target).toEqual(TARGET);
  expect(requested?.origin.sshClient).toBe('203.0.113.7');
  expect(requested?.origin.pid).toBe(process.pid);
  expect(read.records[2]?.origin.sshClient).toBeNull();
  expect(finished?.durationMs).toBeGreaterThanOrEqual(0);

  /* The node's event journal carries each line as `app.control`, readable after a cursor. */
  const journal = createNodeEventJournal({ stateRoot });
  const indexer = createNodeEventIndexer({ journal, stateRoot, runSource: null });
  await indexer.syncNow();
  const page = await journal.read({ after: null, limit: 50 });
  const control = page.events.filter((event) => event.kind === 'app.control');
  expect(
    control.map((event) => [event.subject.id, event.data.phase, event.data.outcome]),
  ).toEqual([
    ['dev-stand:shop-dev', 'requested', null],
    ['dev-stand:shop-dev', 'finished', 'ok'],
    ['dev-stand:shop-dev', 'requested', null],
    ['dev-stand:shop-dev', 'finished', 'failed'],
  ]);
  expect(control[0]?.data.actor).toEqual(OPERATOR);
  /* Indexed once: a second pass adds nothing. */
  expect(await indexer.syncNow()).toBe(0);
});

test('a request the journal cannot record is refused before it runs', async () => {
  const stateRoot = await tempRoot('devkit-apps-control-unwritable-');
  /* A file where the journal's directory belongs: no account, root included, can write under it. */
  await mkdir(stateRoot, { recursive: true });
  await writeFile(path.join(stateRoot, 'apps-control'), 'not a directory');
  await chmod(path.join(stateRoot, 'apps-control'), 0o444);
  let ran = false;
  const refused = auditedAppsControl(
    {
      stateRoot,
      action: 'start',
      surface: 'apps-console',
      target: TARGET,
      actor: OPERATOR,
      env: {},
    },
    async () => {
      ran = true;
    },
    () => ({ outcome: 'ok' }),
  );
  await expect(refused).rejects.toThrow('cannot record this request');
  expect(ran).toBe(false);
});

/** Frozen copy of the closed `0.319.1` / `0.320.0` `apps-control-record/v1` schema. */
const Legacy0319AppsControlRecordSchema = z.strictObject({
  schema: z.literal('apps-control-record/v1'),
  sequence: z.number().int().positive(),
  requestId: z.uuid(),
  phase: z.enum(['requested', 'finished']),
  at: UtcInstantSchema,
  action: z.enum(['start', 'stop', 'restart', 'remove']),
  surface: z.enum([
    'apps-console',
    'devkit-dev',
    'quick-run',
    'apps-restart',
    'typed-call',
    'node-dev-stand',
    'auto-park',
  ]),
  target: z.strictObject({
    kind: z.enum(['dev-stand', 'quick-run', 'deployment', 'units']),
    id: z.string().min(1).max(256),
    roles: z.array(z.string().min(1).max(128)).max(64),
    units: z.array(z.string().min(1).max(256)).max(64),
  }),
  actor: ActorSchema,
  origin: z.strictObject({
    host: z.string().min(1).max(256),
    user: z.string().min(1).max(128).nullable(),
    uid: z.number().int().nonnegative().nullable(),
    pid: z.number().int().positive(),
    cwd: z.string().min(1).max(1_024).nullable(),
    terminal: z.boolean(),
    sshClient: z.string().min(1).max(128).nullable(),
  }),
  caller: z.string().min(1).max(256).nullable().default(null),
  outcome: z.enum(['ok', 'failed', 'cancelled', 'unsupported', 'refused']).nullable(),
  detail: z.string().max(2_048).nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});

function sampleRecordBase(sequence: number, requestId: string) {
  return {
    schema: 'apps-control-record/v1',
    sequence,
    requestId,
    phase: 'finished',
    at: '2026-12-20T05:44:00.000Z',
    action: 'restart',
    actor: OPERATOR,
    origin: {
      host: 'node-a',
      user: 'dev',
      uid: 501,
      pid: 4242,
      cwd: '/tmp',
      terminal: false,
      sshClient: null,
    },
    caller: null,
    outcome: 'ok',
    detail: null,
    durationMs: 12,
  };
}

test('mixed-version apps-control journal tolerates newer enum/v2 entries, keeps sequence monotonic, and writes 0.319.1-compatible v1 wire records', async () => {
  const stateRoot = await tempRoot('devkit-apps-control-mixed-');
  const journalDir = path.join(stateRoot, 'apps-control');
  const currentFile = path.join(journalDir, 'current.jsonl');
  await mkdir(journalDir, { recursive: true });

  const lines = [
    // 1. Legacy 0.319.1 / 0.320.0 closed-enum v1 entry
    JSON.stringify({
      ...sampleRecordBase(1, '11111111-1111-4111-8111-111111111111'),
      surface: 'quick-run',
      target: { kind: 'quick-run', id: 'worker-a', roles: [], units: [] },
    }),
    // 2. Entry written with canonical devkit-process / ad-hoc names
    JSON.stringify({
      ...sampleRecordBase(2, '22222222-2222-4222-8222-222222222222'),
      surface: 'devkit-process',
      target: { kind: 'ad-hoc', id: 'worker-b', roles: [], units: [] },
    }),
    // 3. Future v1 entry introducing unknown enum values and an additive field
    JSON.stringify({
      ...sampleRecordBase(3, '33333333-3333-4333-8333-333333333333'),
      action: 'drain',
      surface: 'future-ui',
      outcome: 'partial',
      target: { kind: 'container', id: 'worker-c', roles: [], units: [] },
      futureField: 'ignored-safely',
    }),
    // 4. Future major contract version
    JSON.stringify({
      schema: 'apps-control-record/v2',
      sequence: 4,
      requestId: '44444444-4444-4444-8444-444444444444',
      at: '2026-12-20T05:45:00.000Z',
    }),
  ];
  await writeFile(currentFile, `${lines.join('\n')}\n`);

  const before = await appsControlJournal(stateRoot).read();
  expect(before.status).toBe('ok');
  if (before.status !== 'ok') throw new Error(`unexpected status ${before.status}`);
  expect(before.lastSequence).toBe(4);
  expect(before.skippedNewerCount).toBe(2);
  expect(
    before.records.map((record) => [
      record.sequence,
      record.surface,
      record.target.kind,
      record.target.id,
    ]),
  ).toEqual([
    [1, 'devkit-process', 'ad-hoc', 'worker-a'],
    [2, 'devkit-process', 'ad-hoc', 'worker-b'],
  ]);

  // Appending succeeds and allocates sequences 5 and 6 past the skipped newer entries
  await auditedAppsControl(
    {
      stateRoot,
      action: 'remove',
      surface: 'devkit-process',
      target: { kind: 'ad-hoc', id: 'worker-d', roles: [], units: [] },
      actor: OPERATOR,
      env: {},
    },
    async () => ({ status: 'ok' }),
    () => ({ outcome: 'ok' }),
  );

  const after = await appsControlJournal(stateRoot).read();
  expect(after.status).toBe('ok');
  if (after.status !== 'ok') throw new Error(`unexpected status ${after.status}`);
  expect(after.lastSequence).toBe(6);
  expect(after.skippedNewerCount).toBe(2);
  expect(
    after.records
      .slice(-2)
      .map((record) => [
        record.sequence,
        record.phase,
        record.surface,
        record.target.kind,
        record.target.id,
      ]),
  ).toEqual([
    [5, 'requested', 'devkit-process', 'ad-hoc', 'worker-d'],
    [6, 'finished', 'devkit-process', 'ad-hoc', 'worker-d'],
  ]);

  // Freshly written v1 wire lines on disk stay 100% readable by already-installed 0.319.1 / 0.320.0 CLIs
  const rawLines = (await readFile(currentFile, 'utf8')).trimEnd().split('\n');
  expect(rawLines).toHaveLength(6);
  for (const rawLine of rawLines.slice(-2)) {
    const parsedLegacy = Legacy0319AppsControlRecordSchema.safeParse(JSON.parse(rawLine));
    expect(parsedLegacy.success).toBe(true);
    if (parsedLegacy.success) {
      expect(parsedLegacy.data.surface).toBe('quick-run');
      expect(parsedLegacy.data.target.kind).toBe('quick-run');
    }
  }
});

test('apps-control journal clearly distinguishes broken JSON, truncated lines, sequence regressions, and incompatible contracts', async () => {
  // 1. Malformed JSON -> corrupt (malformed-json)
  const badJsonRoot = await tempRoot('devkit-apps-control-bad-json-');
  await mkdir(path.join(badJsonRoot, 'apps-control'), { recursive: true });
  await writeFile(
    path.join(badJsonRoot, 'apps-control/current.jsonl'),
    '{"schema":"apps-control-record/v1", broken\n',
  );
  const badJsonRead = await appsControlJournal(badJsonRoot).read();
  expect(badJsonRead.status).toBe('corrupt');
  if (badJsonRead.status === 'corrupt') {
    expect(badJsonRead.reason).toBe('malformed-json');
    expect(badJsonRead.detail).toContain('current.jsonl:1 is malformed JSON');
  }
  await expect(
    auditedAppsControl(
      {
        stateRoot: badJsonRoot,
        action: 'stop',
        surface: 'devkit-process',
        target: TARGET,
        actor: OPERATOR,
        env: {},
      },
      async () => 'ok',
      () => ({ outcome: 'ok' }),
    ),
  ).rejects.toThrow(/is corrupt: current\.jsonl:1 is malformed JSON/u);

  // 2. Truncated line (missing trailing newline) -> corrupt (unterminated-line)
  const truncatedRoot = await tempRoot('devkit-apps-control-truncated-');
  await mkdir(path.join(truncatedRoot, 'apps-control'), { recursive: true });
  await writeFile(
    path.join(truncatedRoot, 'apps-control/current.jsonl'),
    JSON.stringify({
      ...sampleRecordBase(1, '55555555-5555-4555-8555-555555555555'),
      surface: 'quick-run',
      target: { kind: 'quick-run', id: 'worker-a', roles: [], units: [] },
    }),
  );
  const truncatedRead = await appsControlJournal(truncatedRoot).read();
  expect(truncatedRead.status).toBe('corrupt');
  if (truncatedRead.status === 'corrupt') {
    expect(truncatedRead.reason).toBe('unterminated-line');
    expect(truncatedRead.detail).toContain('unterminated line');
  }

  // 3. Structurally invalid v1 record -> corrupt (invalid-record), never silently skipped
  const badStructRoot = await tempRoot('devkit-apps-control-bad-struct-');
  await mkdir(path.join(badStructRoot, 'apps-control'), { recursive: true });
  await writeFile(
    path.join(badStructRoot, 'apps-control/current.jsonl'),
    `${JSON.stringify({
      schema: 'apps-control-record/v1',
      sequence: 1,
      requestId: 'not-a-uuid',
    })}\n`,
  );
  const badStructRead = await appsControlJournal(badStructRoot).read();
  expect(badStructRead.status).toBe('corrupt');
  if (badStructRead.status === 'corrupt') {
    expect(badStructRead.reason).toBe('invalid-record');
  }

  // 4. Sequence regression -> corrupt (sequence-regression)
  const seqRegRoot = await tempRoot('devkit-apps-control-seq-reg-');
  await mkdir(path.join(seqRegRoot, 'apps-control'), { recursive: true });
  const seqLine = JSON.stringify({
    ...sampleRecordBase(2, '66666666-6666-4666-8666-666666666666'),
    surface: 'quick-run',
    target: { kind: 'quick-run', id: 'worker-a', roles: [], units: [] },
  });
  await writeFile(
    path.join(seqRegRoot, 'apps-control/current.jsonl'),
    `${seqLine}\n${seqLine}\n`,
  );
  const seqRegRead = await appsControlJournal(seqRegRoot).read();
  expect(seqRegRead.status).toBe('corrupt');
  if (seqRegRead.status === 'corrupt') {
    expect(seqRegRead.reason).toBe('sequence-regression');
  }

  // 5. Unrelated contract version -> incompatible-contract (explicitly not corrupt)
  const foreignRoot = await tempRoot('devkit-apps-control-foreign-');
  await mkdir(path.join(foreignRoot, 'apps-control'), { recursive: true });
  await writeFile(
    path.join(foreignRoot, 'apps-control/current.jsonl'),
    `${JSON.stringify({ schema: 'other-journal-record/v9', sequence: 1 })}\n`,
  );
  const foreignRead = await appsControlJournal(foreignRoot).read();
  expect(foreignRead.status).toBe('incompatible-contract');
  if (foreignRead.status === 'incompatible-contract') {
    expect(foreignRead.detail).toContain(
      'unsupported contract "other-journal-record/v9"',
    );
    expect(foreignRead.detail).toContain('not file corruption');
  }
  await expect(
    auditedAppsControl(
      {
        stateRoot: foreignRoot,
        action: 'stop',
        surface: 'devkit-process',
        target: TARGET,
        actor: OPERATOR,
        env: {},
      },
      async () => 'ok',
      () => ({ outcome: 'ok' }),
    ),
  ).rejects.toThrow(
    /is incompatible-contract: current\.jsonl:1 uses unsupported contract/u,
  );

  // 6. Default sequencedJournal classifier also separates schema version mismatch from corruption
  const genericDir = path.join(await tempRoot('devkit-generic-journal-'), 'j');
  await mkdir(genericDir, { recursive: true });
  await writeFile(
    path.join(genericDir, 'current.jsonl'),
    `${JSON.stringify({ schema: 'generic-record/v2', sequence: 1, note: 'newer' })}\n`,
  );
  const genericJournal = sequencedJournal({
    directory: genericDir,
    schema: z.strictObject({
      schema: z.literal('generic-record/v1'),
      sequence: z.number().int().positive(),
      note: z.string(),
    }),
    fileMode: 0o640,
    directoryMode: 0o750,
  });
  const genericRead = await genericJournal.read();
  expect(genericRead.status).toBe('incompatible-contract');
  if (genericRead.status === 'incompatible-contract') {
    expect(genericRead.detail).toContain('unsupported contract "generic-record/v2"');
  }
});
