import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { participantsOf } from '../src/backlog-contract-journal.ts';
import { describeBacklogContract } from '../src/backlog-contract-report.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import {
  isRouteKey,
  parseParticipantArgument,
  participantForPolicy,
  participantSchema,
} from '../src/participant-identity.ts';
import { inspectParticipantIdentity } from '../src/participant-identity-audit.ts';
import type { RepositoryPolicy } from '../src/repository-content-contract.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

const at = '2026-09-28 12:00 +07:00';
const full = {
  role: 'implemented',
  harness: 'Example Harness',
  model: 'runtime-model.42',
  address: 'peer:session/123',
  title: 'Session: one, two = three',
};
const tempRoot = temporaryRoots();
const document = (entries: unknown[]) =>
  `---\n${Bun.YAML.stringify({ title: 'Example task', status: 'inbox', created: '2026-09-01 12:00 +07:00', updated: at, participants: entries }, null, 2)}\n---\n\nBody.\n`;
async function fixture(policy?: RepositoryPolicy) {
  const root = await tempRoot('participant-identity-');
  const folder = path.join(root, 'docs/backlog/inbox');
  await mkdir(folder, { recursive: true });
  if (policy !== undefined)
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/fixture', project: 'fixture', policy },
        rules: { participantIdentitySince: at },
      }),
    );
  const file = path.join(folder, '2026-09-01-example.md');
  await writeFile(
    file,
    '---\ntitle: Example task\nstatus: inbox\ncreated: 2026-09-01 12:00 +07:00\nupdated: 2026-09-01 12:00 +07:00\n---\n\nBody.\n',
  );
  return { root, file };
}

test('the private schema retains every supplied fact for every declared role', () => {
  for (const role of ['authored', 'implemented', 'validated', 'led', 'handed-over']) {
    const entry = { ...full, role, at };
    expect(participantSchema('own-private').parse(entry)).toEqual(entry);
    expect(participantsOf(Bun.YAML.stringify({ participants: [entry] }))).toEqual([
      { ...entry, who: '', name: '', project: '' },
    ]);
  }
});

for (const missing of ['harness', 'model'])
  test(`a missing ${missing} is refused by name before touching the document`, async () => {
    const fields = Object.fromEntries(
      Object.entries(full).filter(([key]) => key !== missing),
    );
    const parsed = participantSchema('own-private').safeParse({ ...fields, at });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toEqual([missing]);
    const { file } = await fixture('own-private');
    const before = await readFile(file, 'utf8');
    await expect(appendParticipant({ environment, file, fields })).rejects.toThrow(
      `${missing} is required`,
    );
    expect(await readFile(file, 'utf8')).toBe(before);
  });

test('a human carries a name and no invented agent identity', () => {
  const entry = { role: 'authored', name: 'Example Author', at };
  expect(participantSchema('own-private').parse(entry)).toEqual(entry);
  expect(participantSchema('public-source').parse(entry)).toEqual(entry);
  expect(
    participantSchema('own-private').safeParse({ ...entry, model: full.model }).success,
  ).toBe(false);
});

test('a private participant preserves either declared route and an explicitly unknown model', async () => {
  for (const entry of [
    { role: 'authored', harness: 'Codex Desktop', model: '', title: 'Example task', at },
    {
      role: 'implemented',
      harness: 'Example Harness',
      model: full.model,
      address: full.address,
      at,
    },
  ])
    expect(participantSchema('own-private').parse(entry)).toEqual(entry);
  expect(
    participantSchema('own-private').safeParse({
      role: 'authored',
      harness: 'Codex Desktop',
      model: '',
      at,
    }).success,
  ).toBe(false);
  const { file } = await fixture('own-private');
  const fields = {
    role: 'validated',
    harness: 'Codex Desktop',
    model: '',
    title: 'Example task',
  };
  await appendParticipant({
    environment,
    file,
    fields,
    now: new Date('2026-09-28T05:00:00Z'),
  });
  const written = await readFile(file, 'utf8');
  expect(
    participantsOf(written.slice(4, written.indexOf('\n---', 4))).at(-1)?.model,
  ).toBe('');
  expect(await readFile(file, 'utf8')).not.toContain('address:');
  expect(
    participantSchema('public-source').safeParse({
      role: 'validated',
      harness: 'Codex Desktop',
      model: '',
      at,
    }).success,
  ).toBe(true);
});

for (const policy of ['public-source', 'client-source'] satisfies RepositoryPolicy[])
  test(`${policy} projects routing out and rejects a raw leak`, async () => {
    expect(participantForPolicy(full, policy, at)).toEqual({
      role: full.role,
      harness: full.harness,
      model: full.model,
      at,
    });
    const leaked = participantSchema(policy).safeParse({ ...full, at });
    expect(leaked.success).toBe(false);
    if (!leaked.success)
      expect(leaked.error.issues.map((issue) => issue.path.join('.'))).toEqual([
        'address',
        'title',
      ]);
    /* Client source passports omit identity.policy and receive policy from the caller/paired -dev. */
    const { file } = await fixture(policy === 'client-source' ? undefined : policy);
    await appendParticipant({
      environment,
      file,
      fields: full,
      ...(policy === 'client-source' ? { policy } : {}),
    });
    const written = await readFile(file, 'utf8');
    expect(written).not.toContain(full.address);
    expect(written).not.toContain(full.title);
    expect(written).toContain(full.model);
    if (policy === 'public-source') {
      await expect(
        appendParticipant({ environment, file, fields: full, policy: 'own-private' }),
      ).rejects.toThrow('participant-policy-conflict');
    }
  });

test('policy is declared, never guessed from a path', async () => {
  const { file } = await fixture();
  await expect(appendParticipant({ environment, file, fields: full })).rejects.toThrow(
    'participant-policy-required',
  );
  await appendParticipant({ environment, file, fields: full, policy: 'own-private' });
  expect(await readFile(file, 'utf8')).toContain(full.model);
});

test('stamp round-trips exact punctuation and preserves the entire older journal', async () => {
  const { file } = await fixture('own-private');
  const before = document([
    { role: 'authored', who: 'Historical unknown', at: '2026-09-01 12:00 +07:00' },
  ]);
  await writeFile(file, before);
  const fields = { ...full, title: '123\nline: #two, three' };
  await appendParticipant({
    environment,
    file,
    fields,
    now: new Date('2026-09-28T05:00:00Z'),
  });
  const after = await readFile(file, 'utf8');
  expect(after).toContain(before.slice(0, before.indexOf('\n---', 4)));
  expect(participantsOf(after.slice(4, after.indexOf('\n---', 4))).at(-1)).toEqual({
    ...fields,
    at,
    who: '',
    name: '',
    project: 'fixture',
  });
});

test('new journal entries are enforced individually, not by the task updated stamp', async () => {
  const { root, file } = await fixture('own-private');
  const old = {
    role: 'authored',
    harness: 'Historical harness',
    at: '2026-09-01 12:00 +07:00',
  };
  await writeFile(file, document([old, { ...full, at }, { ...full, model: ' ', at }]));
  const before = await readFile(file, 'utf8');
  const first = await inspectBacklogContract({ root });
  const second = await inspectBacklogContract({ root });
  expect(first.participantIdentity).toEqual(second.participantIdentity);
  expect(first.participantIdentity).toMatchObject({
    entries: 3,
    complete: 1,
    incomplete: 2,
    unknown: 0,
    since: at,
    policy: 'own-private',
  });
  expect(
    first.participantIdentity.issues
      .filter((issue) => issue.disposition === 'enforced')
      .map((issue) => [issue.entry, issue.field]),
  ).toEqual([[3, 'model']]);
  expect(
    first.findings
      .filter((finding) => finding.reason === 'participant-identity')
      .map((finding) => finding.token),
  ).toEqual(['participants[3].model']);
  expect(await readFile(file, 'utf8')).toBe(before);
});

test('missing policy is unknown, not measured incompleteness; malformed history stays audit-only', () => {
  expect(
    inspectParticipantIdentity({ file: 'example.md', text: document([{ ...full, at }]) }),
  ).toMatchObject({ entries: 1, incomplete: 0, unknown: 1 });
  const text = document([]).replace(/participants:\s*\[\]/, 'participants: invalid');
  expect(
    inspectParticipantIdentity({
      file: 'example.md',
      text,
      policy: 'own-private',
      since: at,
    }).issues[0]?.disposition,
  ).toBe('historical');
});

test('CLI argument parsing preserves JSON strings and refuses duplicate fields', () => {
  expect(parseParticipantArgument(JSON.stringify(full))).toEqual(full);
  expect(parseParticipantArgument('role=authored,name=Example Author')).toEqual({
    role: 'authored',
    name: 'Example Author',
  });
  expect(() => parseParticipantArgument('role=authored,role=implemented')).toThrow(
    'unique',
  );
});

test('unknown roles, empty identity and impossible timestamps are rejected', () => {
  for (const entry of [
    { ...full, at, role: 'reviewed' },
    { ...full, at, model: ' ' },
    { ...full, at: '2026-02-31 12:00 +07:00' },
    { ...full, at: '2026-09-28' },
    { ...full, at, extra: 'unknown' },
  ])
    expect(participantSchema('own-private').safeParse(entry).success).toBe(false);
});

test('the portable identity contract bundles for a browser without server shims', async () => {
  const { root } = await fixture();
  const { exitCode: code, stderr: errors } = await runProcess(
    [
      process.execPath,
      'build',
      path.resolve(import.meta.dir, '../src/participant-identity.ts'),
      '--target=browser',
      '--outfile',
      path.join(root, 'identity.js'),
    ],
    process.cwd(),
  );
  expect({ code, errors }).toEqual({ code: 0, errors: '' });
  expect((await readFile(path.join(root, 'identity.js'), 'utf8')).length).toBeGreaterThan(
    100,
  );
});

test('a flow-form header is refused without corrupting its historical journal', async () => {
  const { file } = await fixture('own-private');
  const before = `---\n${Bun.YAML.stringify({ title: 'Example', participants: [{ role: 'authored', name: 'Example Author', at }] })}\n---\n`;
  await writeFile(file, before);
  await expect(appendParticipant({ environment, file, fields: full })).rejects.toThrow(
    'flow-form',
  );
  expect(await readFile(file, 'utf8')).toBe(before);
});

test('CLI stamp and historical audit are deterministic and read-only', async () => {
  const { root, file } = await fixture('own-private');
  const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
  const run = async (args: string[]) => {
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess([process.execPath, cli, ...args], process.cwd(), {
      environmentWith: environment,
    });
    return { code, stdout, stderr };
  };
  expect((await run(['stamp', '--participant', JSON.stringify(full), file])).code).toBe(
    0,
  );
  await writeFile(
    file,
    document([
      { role: 'authored', who: 'Old opaque identity', at: '2026-09-01 12:00 +07:00' },
    ]),
  );
  const before = await readFile(file, 'utf8');
  const args = ['backlog', root, '--audit-participants'];
  const first = await run(args);
  expect(first.code).toBe(0);
  expect(first).toEqual(await run(args));
  expect(JSON.parse(first.stdout)).toMatchObject({
    schema: 'participant-identity-audit/v1',
    entries: 1,
    incomplete: 1,
  });
  expect((await run([...args, '--write'])).stderr).toContain('read-only');
  expect(await readFile(file, 'utf8')).toBe(before);
  await writeFile(file, document([{ ...full, model: ' ', at }]));
  expect((await run(args)).code).toBe(1);
});

test('a model that reports its own absence is refused, and the explicit unknown stays valid', () => {
  const entry = { role: 'implemented', harness: 'Codex Desktop', title: 'Example', at };
  /* The ready Russian vocabulary names an absent model by word stems: alone, after a word, before one. */
  const russian = documentVocabulary('ru').absentModel.flatMap((stem) => [
    stem,
    `model ${stem}`,
    `${stem} model`,
  ]);
  const placeholders = [...russian, 'unknown', 'N/A', 'not reported', '—', '?'];
  for (const model of placeholders) {
    const parsed = participantSchema('own-private').safeParse({ ...entry, model });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toEqual(['model']);
      expect(parsed.error.issues[0]?.message).toContain('placeholder prose');
    }
  }
  for (const model of ['', 'GPT-6', 'Opus 5.5', 'gpt-6.1-sol', 'Fable 5.1'])
    expect(participantSchema('own-private').safeParse({ ...entry, model }).success).toBe(
      true,
    );
});

test('the identity audit counts a placeholder model as an incomplete entry', () => {
  const audit = (model: string) =>
    inspectParticipantIdentity({
      file: 'task.md',
      text: document([{ ...full, model, at }]),
      policy: 'own-private',
      since: at,
    });
  expect(audit('not reported').incomplete).toBe(1);
  expect(audit('not reported').issues.map((issue) => issue.field)).toEqual(['model']);
  expect(audit('').incomplete).toBe(0);
  expect(audit('GPT-6').complete).toBe(1);
});

const noValue = (rows: string) =>
  `---\ntitle: Example task\nstatus: inbox\ncreated: 2026-09-01 12:00 +07:00\nupdated: ${at}\nparticipants:\n${rows}---\n\nBody.\n`;
const row = (model: string, when: string) =>
  `  - role: authored\n    harness: Example Harness\n${model}    title: Example task\n    at: ${when}\n`;

test('a model with no value is refused as an unknown that was never stated, and the message names both spellings', () => {
  const base = { role: 'authored', harness: 'Example Harness', title: 'Example', at };
  for (const entry of [{ ...base, model: null }, base]) {
    const parsed = participantSchema('own-private').safeParse(entry);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toEqual(['model']);
      const message = parsed.error.issues[0]?.message ?? '';
      expect(message).toContain("model: ''");
      expect(message).toContain('exact runtime signal');
    }
  }
  for (const model of ['', 'Opus 5.5'])
    expect(participantSchema('own-private').safeParse({ ...base, model }).success).toBe(
      true,
    );
});

test('after the threshold `model:` with no value is refused under the same threshold as a missing key; the explicit empty string and a named model pass', () => {
  const audit = (model: string, when: string) =>
    inspectParticipantIdentity({
      file: 'task.md',
      text: noValue(row(model, when)),
      policy: 'own-private',
      since: at,
    });
  const after = '2026-09-29 13:00 +07:00';
  for (const model of ['    model:\n', '    model: null\n', '']) {
    const found = audit(model, after);
    expect(found.incomplete).toBe(1);
    expect(found.issues.map((issue) => [issue.field, issue.disposition])).toEqual([
      ['model', 'enforced'],
    ]);
    expect(found.issues[0]?.message).toContain("model: ''");
  }
  expect(audit("    model: ''\n", after).complete).toBe(1);
  expect(audit('    model: Opus 5.5\n', after).complete).toBe(1);
  const before = audit('    model:\n', '2026-09-20 12:00 +07:00');
  expect(before.issues.map((issue) => issue.disposition)).toEqual(['historical']);
});

test('the backlog report refuses `model:` with no value after the threshold and prints the threshold', async () => {
  const report = await contract([
    { ...full, model: null, at: later },
    { ...full, model: '', at: '2026-09-29 13:00 +07:00' },
  ]);
  expect(enforced(report)).toEqual([[1, 'model']]);
  expect(describeBacklogContract(report)).toContain(`since ${at}`);
});

const routeKeys = [
  'host-a:session-a',
  'host-b:project-x',
  'host-a:app/0198a3c4-7b1e-7d2a-9f10-3c5d2e8a1b64',
  full.address,
];
const notRouteKeys = [
  'Host A - Session',
  'router host-a:session-a',
  'Session worker · HOST-A',
  'node:thread:local:01a06aa7-3b1e-7d2a-9f10-3c5d2e8a1b64',
  'Host-a:session-a',
  'host-a',
  'host-a:',
  ':session-a',
  'host-a: session-a',
];

test('a route key is <machine>:<session>; thread ids and prose are not route keys', () => {
  for (const address of routeKeys) {
    expect(isRouteKey(address)).toBe(true);
    expect(
      participantSchema('own-private').safeParse({ ...full, address, at }).success,
    ).toBe(true);
  }
  for (const address of notRouteKeys) {
    expect(isRouteKey(address)).toBe(false);
    const parsed = participantSchema('own-private').safeParse({ ...full, address, at });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toEqual([
        'address',
      ]);
      expect(parsed.error.issues[0]?.message).toContain('route key <machine>:<session>');
    }
  }
});

test('the writer refuses an address that is not a route key and leaves the document alone', async () => {
  const { file } = await fixture('own-private');
  const before = await readFile(file, 'utf8');
  await expect(
    appendParticipant({
      environment,
      file,
      fields: { ...full, address: 'router host-a:session-a' },
    }),
  ).rejects.toThrow('address must be a route key');
  expect(await readFile(file, 'utf8')).toBe(before);
});

const later = '2026-09-29 12:00 +07:00';
async function contract(entries: unknown[]) {
  const { root, file } = await fixture('own-private');
  await writeFile(file, document(entries));
  return inspectBacklogContract({ root });
}
const enforced = (report: Awaited<ReturnType<typeof contract>>) =>
  report.participantIdentity.issues
    .filter((issue) => issue.disposition === 'enforced')
    .map((issue) => [issue.entry, issue.field]);

test('after the threshold a row whose address is not a route key is refused, and the threshold is printed', async () => {
  const report = await contract([
    { ...full, address: 'node:thread:local:01a06aa7-3b1e', at: later },
    { ...full, at: '2026-09-29 13:00 +07:00' },
  ]);
  expect(enforced(report)).toEqual([[1, 'address']]);
  expect(
    report.findings
      .filter((finding) => finding.reason === 'participant-identity')
      .map((finding) => finding.token),
  ).toEqual(['participants[1].address']);
  const text = describeBacklogContract(report);
  expect(text).toContain('❌');
  expect(text).toContain(`since ${at}`);
});

test('before the threshold the same address is named, not counted', async () => {
  const report = await contract([
    { ...full, address: 'Host A - Session', at: '2026-09-20 12:00 +07:00' },
  ]);
  expect(enforced(report)).toEqual([]);
  expect(report.participantIdentity.issues.map((issue) => issue.disposition)).toEqual([
    'historical',
  ]);
  expect(
    report.findings.filter((finding) => finding.reason === 'participant-identity'),
  ).toEqual([]);
});

test('after the threshold a row dated earlier than the row above it is refused', async () => {
  const report = await contract([
    { ...full, at: later },
    { ...full, at: '2026-09-29 11:00 +07:00' },
  ]);
  expect(enforced(report)).toEqual([[2, 'at']]);
  const issue = report.participantIdentity.issues[0];
  expect(issue?.message).toContain('append-only in time order');
  expect(issue?.message).toContain(later);
  expect(report.participantIdentity).toMatchObject({ complete: 1, incomplete: 1 });
  const text = describeBacklogContract(report);
  expect(text).toContain('participant-identity');
  expect(text).toContain('append-only in time order');
  expect(text).toContain(`since ${at}`);
});

test('rows are ordered as instants: mixed offsets neither falsely refuse nor hide an earlier row', () => {
  const audit = (first: string, second: string) =>
    inspectParticipantIdentity({
      file: 'task.md',
      text: document([
        { ...full, at: first },
        { ...full, at: second },
      ]),
      policy: 'own-private',
      since: at,
    });
  // 06:00 UTC is 13:00 +07:00: later than 12:00 +07:00, though it sorts earlier as a string.
  expect(audit('2026-09-29 12:00 +07:00', '2026-09-29 06:00 +00:00').issues).toEqual([]);
  // 12:00 +07:00 is 05:00 UTC: earlier than 06:00 UTC, though it sorts later as a string.
  expect(
    audit('2026-09-29 06:00 +00:00', '2026-09-29 12:00 +07:00').issues.map((issue) => [
      issue.entry,
      issue.field,
      issue.disposition,
    ]),
  ).toEqual([[2, 'at', 'enforced']]);
  // The same instant written twice is in order.
  expect(audit('2026-09-29 12:00 +07:00', '2026-09-29 05:00 +00:00').issues).toEqual([]);
  // `+0000` places an instant too; the shape rule on `at` is a separate issue.
  const compact = audit('2026-09-29 12:00 +07:00', '2026-09-29 04:00 +0000');
  expect(
    compact.issues.filter((issue) => issue.message.includes('append-only')).length,
  ).toBe(1);
});

test('the order refusal follows the date of the new row, not the row above', () => {
  const issues = (rows: unknown[]) =>
    inspectParticipantIdentity({
      file: 'task.md',
      text: document(rows),
      policy: 'own-private',
      since: at,
    }).issues.map((issue) => [issue.entry, issue.field, issue.disposition]);
  expect(
    issues([
      { ...full, at: later },
      { ...full, at: '2026-09-27 12:00 +07:00' },
    ]),
  ).toEqual([[2, 'at', 'historical']]);
  expect(
    issues([
      { ...full, at: '2026-09-27 12:00 +07:00' },
      { ...full, at: '2026-09-26 12:00 +07:00' },
    ]),
  ).toEqual([[2, 'at', 'historical']]);
});

test('a row with no placeable date is not the row above, and a journal in order is complete', () => {
  const audit = (rows: unknown[]) =>
    inspectParticipantIdentity({
      file: 'task.md',
      text: document(rows),
      policy: 'own-private',
      since: at,
    });
  const unplaced = audit([
    { ...full, at: later },
    { ...full, at: 'yesterday' },
    { ...full, at: '2026-09-29 11:00 +07:00' },
  ]);
  expect(unplaced.issues.map((issue) => [issue.entry, issue.field])).toEqual([
    [2, 'at'],
    [3, 'at'],
  ]);
  expect(
    audit([
      { ...full, at: later },
      { ...full, at: later },
      { ...full, at: '2026-09-30 09:00 +07:00' },
    ]),
  ).toMatchObject({
    entries: 3,
    complete: 3,
    incomplete: 0,
    issues: [],
  });
  const undeclared = inspectParticipantIdentity({
    file: 'task.md',
    text: document([
      { ...full, at: later },
      { ...full, at: '2026-09-29 11:00 +07:00' },
    ]),
  });
  expect(
    undeclared.issues.map((issue) => [issue.entry, issue.field, issue.disposition]),
  ).toEqual([
    [1, 'policy', 'unconfigured'],
    [2, 'policy', 'unconfigured'],
    [2, 'at', 'unconfigured'],
  ]);
});
