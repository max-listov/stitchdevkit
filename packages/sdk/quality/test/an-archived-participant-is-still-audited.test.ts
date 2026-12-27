import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { statedTask } from './fixtures/stated-task.ts';

const temporary = temporaryRoots();
const at = '2026-10-07 12:00 +07:00';
const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
const invalidRow = `  - role: authored
    harness: Example Harness
    model: not reported
    address: node:thread:local:00000000-0000-4000-8000-000000000001
    title: Example author
    at: ${at}`;
const validRow = `  - role: authored
    harness: Example Harness
    model: ''
    title: Example author
    at: ${at}`;

function document(status: string, row = invalidRow): string {
  return `---
title: Example task
description: It is broken
status: ${status}
created: ${at}
updated: ${at}
${status === 'done' ? `completed: ${at}\n` : ''}participants:
${row}
  - role: implemented
    harness: Example Harness
    model: runtime-model.42
    title: Example executor
    at: ${at}
---

## Plan

- [x] Read the original journal.
  Done: \`record.ts:1\` — the original rows are retained.

## Acceptance

- [x] Preserve the record.
  Verified: this fixture checks the original bytes.
`;
}

async function fixture(files: Record<string, string>, backlogRoot = 'docs/backlog') {
  const root = await temporary('participant-archive-');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/fixture',
        project: 'fixture',
        policy: 'own-private',
      },
      layout: {
        backlogRoots: {
          values: [backlogRoot],
          reason: 'The fixture checks exactly this archive root.',
        },
      },
      rules: {
        participantIdentitySince: at,
        vocabulary: 'en',
        taskBodySince: at,
        requiredFields: [
          { field: 'completed', since: at, shape: 'timestamp', stages: ['done'] },
        ],
        requiredParticipantRoles: [
          { roles: ['authored'], since: at },
          { roles: ['implemented'], since: at, stages: ['done'] },
        ],
      },
    }),
  );
  for (const [file, text] of Object.entries(files)) {
    const absolute = path.join(root, file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, statedTask(absolute, text));
  }
  return root;
}

const run = (root: string, flags: string[] = []) =>
  runProcess([process.execPath, cli, 'backlog', root, ...flags], process.cwd());

test('an immutable identity stays visible without asking the backlog to rewrite it', async () => {
  const file = 'docs/backlog/done/2026-10-07-example.md';
  const text = document('done');
  const root = await fixture({ [file]: text });
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(
    report.unsettleable.map(({ file, reason, token, repairable }) => ({
      file,
      reason,
      token,
      repairable,
    })),
  ).toEqual([
    {
      file,
      reason: 'participant-identity',
      token: 'participants[1].model',
      repairable: false,
    },
    {
      file,
      reason: 'participant-identity',
      token: 'participants[1].address',
      repairable: false,
    },
  ]);
  expect(
    report.participantIdentity.issues.map(({ field, disposition }) => ({
      field,
      disposition,
    })),
  ).toEqual([
    { field: 'address', disposition: 'enforced' },
    { field: 'model', disposition: 'enforced' },
  ]);
  expect(report.participantIdentity).toMatchObject({
    entries: 2,
    complete: 1,
    incomplete: 1,
  });
  expect(report.repairs.has(file)).toBe(false);

  const normal = await run(root);
  expect(normal.exitCode).toBe(0);
  expect(normal.stdout).toContain('2 finding(s)');
  expect(normal.stdout).toContain('participant-identity');
  const audit = await run(root, ['--audit-participants']);
  expect(audit.exitCode).toBe(1);
  expect(JSON.parse(audit.stdout)).toMatchObject({
    schema: 'participant-identity-audit/v1',
    entries: 2,
    incomplete: 1,
    issues: [
      { file, entry: 1, field: 'address', disposition: 'enforced' },
      { file, entry: 1, field: 'model', disposition: 'enforced' },
    ],
  });
  expect((await run(root, ['--write'])).exitCode).toBe(0);
  expect(await readFile(path.join(root, file), 'utf8')).toBe(text);
});

for (const stage of ['inbox', 'planned', 'in-progress']) {
  test(`the same raw handoff in ${stage} is refused before acceptance or archival`, async () => {
    const file = `docs/backlog/${stage}/2026-10-07-incoming.md`;
    const text = document(stage);
    const archive = 'docs/backlog/done/2026-10-07-old.md';
    const root = await fixture({ [file]: text, [archive]: document('done') });
    const report = await inspectBacklogContract({ root });
    expect(
      report.findings
        .filter(({ reason }) => reason === 'participant-identity')
        .map(({ file, token }) => ({ file, token })),
    ).toEqual([
      { file, token: 'participants[1].model' },
      { file, token: 'participants[1].address' },
    ]);
    expect(report.unsettleable.every(({ file }) => file === archive)).toBe(true);
    const checked = await run(root);
    expect(checked.exitCode).toBe(1);
    expect(checked.stdout).toContain(`${file}:1 participant-identity`);
    expect(checked.stdout).toContain('model is placeholder prose');
    expect(checked.stdout).toContain('address must be a route key');
    expect(await readFile(path.join(root, file), 'utf8')).toBe(text);
    expect(
      await Bun.file(
        path.join(root, 'docs/backlog/done/2026-10-07-incoming.md'),
      ).exists(),
    ).toBe(false);
  });
}

test('unknown models and a native source trace are preserved without inventing a route', async () => {
  const file = 'docs/backlog/inbox/2026-10-07-incoming.md';
  const text = `${document('inbox', validRow)}
Source thread: node:thread:local:00000000-0000-4000-8000-000000000001
`;
  const root = await fixture({ [file]: text });
  expect((await run(root)).exitCode).toBe(0);
  expect((await run(root, ['--audit-participants'])).exitCode).toBe(0);
  expect(await readFile(path.join(root, file), 'utf8')).toBe(text);
});

test('native return IDs do not make an invalid raw address acceptable', async () => {
  const file = 'docs/backlog/inbox/2026-10-07-incoming.md';
  const text = document('inbox').replace(
    '\n---\n\n## Plan',
    `
workItemId: 00000000-0000-4000-8000-000000000002
handoffId: 00000000-0000-4000-8000-000000000003
---

## Plan`,
  );
  const root = await fixture({ [file]: text });
  expect((await run(root)).exitCode).toBe(1);
  const report = await inspectBacklogContract({ root });
  expect(report.findings.some(({ token }) => token === 'participants[1].address')).toBe(
    true,
  );
  expect(await readFile(path.join(root, file), 'utf8')).toBe(text);
});

test('only a declared canonical archive receives the immutable classification', async () => {
  for (const file of [
    'docs/done/2026-10-07-example.md',
    'docs/backlog/planned/done/2026-10-07-example.md',
  ]) {
    const root = await fixture({ [file]: document('done') });
    const report = await inspectBacklogContract({ root });
    expect(
      report.findings.filter(({ reason }) => reason === 'participant-identity'),
    ).toHaveLength(2);
    expect(
      report.unsettleable.filter(({ reason }) => reason === 'participant-identity'),
    ).toEqual([]);
    expect((await run(root)).exitCode).toBe(1);
  }
  const root = await fixture(
    { 'notes/tasks/done/2026-10-07-example.md': document('done') },
    'notes/tasks',
  );
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(
    report.unsettleable.filter(({ reason }) => reason === 'participant-identity'),
  ).toHaveLength(2);
});

test('archival leaves completion, lifecycle and open boxes enforceable', async () => {
  const file = 'docs/backlog/done/2026-10-07-example.md';
  const cases = [
    {
      text: document('done').replace(`completed: ${at}\n`, ''),
      reason: 'missing-required-field',
    },
    {
      text: document('done').replace('status: done', 'status: in-progress'),
      reason: 'status-contradicts-directory',
    },
    {
      text: document('done').replace(
        '- [x] Preserve the record.',
        '- [ ] Preserve the record.',
      ),
      reason: 'open-box-in-closed-record',
    },
    {
      text: document('done').replace('title: Example task', 'title: Example: task'),
      reason: 'frontmatter-unparseable',
    },
  ];
  for (const { text, reason } of cases) {
    const root = await fixture({ [file]: text });
    const report = await inspectBacklogContract({ root });
    expect(report.findings.some((finding) => finding.reason === reason)).toBe(true);
    expect((await run(root)).exitCode).toBe(1);
    expect(await readFile(path.join(root, file), 'utf8')).toBe(text);
  }
});

test('missing historical roles stay observable while the same live task is actionable', async () => {
  for (const stage of ['done', 'inbox']) {
    const file = `docs/backlog/${stage}/2026-10-07-example.md`;
    const text = document(stage).replace('  - role: authored', '  - role: validated');
    const root = await fixture({ [file]: text });
    const report = await inspectBacklogContract({ root });
    const lane = stage === 'done' ? report.unsettleable : report.findings;
    expect(
      lane.some((finding) => finding.reason === 'missing-required-participant-role'),
    ).toBe(true);
    expect((await run(root)).exitCode).toBe(stage === 'done' ? 0 : 1);
    expect(await readFile(path.join(root, file), 'utf8')).toBe(text);
  }
});
