import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TASK_WAITING_ON_CONFORMANCE } from 'stitchdevkit/quality/backlog/browser';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { repairBacklogContract } from '../src/backlog-contract-repair.ts';
import { replaceInspectedBacklogFile } from '../src/backlog-repair-file.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { stampDocument } from '../src/document-stamp.ts';
import {
  assertTaskWaitingOnDocument,
  assertTaskWaitingOnFrontmatter,
} from '../src/task-waiting-on-write.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

const tempRoot = temporaryRoots();
const document = (header: string, stage = 'planned') =>
  `---\ntitle: Review result\nstatus: ${stage}\nupdated: 2026-11-05 12:00 +07:00\ncategory: ops\npriority: normal\n${header}\n---\n`;
const fields = {
  role: 'edited',
  harness: 'Codex Desktop',
  model: 'test-model',
  address: 'host:app/0198a3c4-7b1e-7d2a-9f10-3c5d2e8a1b64',
};

for (const item of TASK_WAITING_ON_CONFORMANCE) {
  test(`waiting-on backlog corpus: ${item.name}`, async () => {
    const root = await tempRoot('wait-validator-');
    const file = path.join(root, 'docs/backlog/planned/2026-11-05-review.md');
    await mkdir(path.dirname(file), { recursive: true });
    const source = item.frontmatter.startsWith('{')
      ? `---\n{title: Review result, status: planned, updated: '2026-11-05 12:00 +07:00', category: ops, priority: normal, ${item.frontmatter.slice(1)}\n---\n`
      : document(item.frontmatter.replace(/^title: [^\r\n]*(?:\r?\n|$)/, ''));
    await writeFile(file, source);
    const report = await inspectBacklogContract({ root });
    const failures = report.findings.filter(
      (finding) =>
        finding.reason.startsWith('waiting-on-') ||
        ['frontmatter-unparseable', 'duplicate-frontmatter-key'].includes(finding.reason),
    );
    // A Markdown closing fence ends the header; a second YAML document is body text.
    const invalid =
      item.expected.status === 'invalid' && !item.name.startsWith('multiple documents');
    expect(failures.length > 0).toBe(invalid);
  });
}

for (const item of TASK_WAITING_ON_CONFORMANCE) {
  test(`waiting-on writer admission corpus: ${item.name}`, () => {
    if (item.expected.status === 'invalid')
      expect(() => assertTaskWaitingOnFrontmatter(item.frontmatter, 'task.md')).toThrow(
        'waiting-on-',
      );
    else
      expect(() =>
        assertTaskWaitingOnFrontmatter(item.frontmatter, 'task.md'),
      ).not.toThrow();
  });
}

test('Markdown closing fence keeps YAML-looking body out of writer admission', () => {
  expect(() =>
    assertTaskWaitingOnDocument(
      '---\nwaiting-on: []\n---\nwaiting-on: broken\n',
      'task.md',
    ),
  ).not.toThrow();
});

test('backlog reports original coordinates and mixed-list errors without guessed repairs', async () => {
  const root = await tempRoot('wait-backlog-');
  const relative = 'docs/backlog/planned/2026-11-05-review.md';
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  const source = document(
    'waiting-on:\n  - who: owner\n    what: Review result\n  - who: release\n    what: Invalid recipient',
  );
  await writeFile(path.join(root, relative), source);
  const report = await inspectBacklogContract({ root });
  expect(report.findings.filter(({ line }) => line > 1)).toEqual([
    {
      file: relative,
      line: 10,
      token: 'waiting-on.1.who',
      reason: 'waiting-on-invalid-entry',
      hint: expect.stringContaining('owner'),
      repairable: false,
    },
  ]);
  expect((await repairBacklogContract({ root, report })).written).toEqual([]);
  expect(await readFile(path.join(root, relative), 'utf8')).toBe(source);
});

test('immutable done waits are diagnostic and remain unwritten', async () => {
  const root = await tempRoot('wait-history-');
  const file = path.join(root, 'docs/backlog/done/2026-11-05-review.md');
  await mkdir(path.dirname(file), { recursive: true });
  const source = document('waiting-on: [{kind: consumer, what: Review result}]', 'done');
  await writeFile(file, source);
  const report = await inspectBacklogContract({ root });
  expect(report.findings.filter((item) => item.reason.startsWith('waiting-on'))).toEqual(
    [],
  );
  expect(
    report.unsettleable.filter((item) => item.reason === 'waiting-on-invalid-entry'),
  ).toHaveLength(2);
  expect((await repairBacklogContract({ root, report })).written).toEqual([]);
  expect(await readFile(file, 'utf8')).toBe(source);
});

for (const writer of ['stamp', 'participant', 'collapsed', 'repair']) {
  test(`${writer} refuses invalid waits before any disk mutation`, async () => {
    const root = await tempRoot('wait-writer-');
    const relative = 'task.md';
    const file = path.join(root, relative);
    const journal =
      writer === 'collapsed'
        ? `participants:\n  - role: edited\n    harness: Codex Desktop\n    model: test-model\n    address: ${fields.address}\n    at: 2026-11-05 12:00 +07:00\n`
        : '';
    const source = document(
      `${journal}waiting-on: [{who: release, what: Review result}]`,
    );
    await writeFile(file, source);
    await chmod(file, 0o640);
    const before = await stat(file);
    const operation =
      writer === 'stamp'
        ? stampDocument({ environment, file })
        : writer === 'repair'
          ? replaceInspectedBacklogFile({
              root,
              file: relative,
              original: source,
              contents: source.replace('Review result', 'Changed title'),
            })
          : appendParticipant({ environment, file, fields, policy: 'own-private' });
    await expect(operation).rejects.toThrow('waiting-on-invalid-entry');
    expect(await readFile(file, 'utf8')).toBe(source);
    expect((await stat(file)).mode).toBe(before.mode);
    expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
    expect(await readdir(root)).toEqual([relative]);
  });
}

test('repair also refuses a proposal that introduces an invalid wait', async () => {
  const root = await tempRoot('wait-repair-');
  const source = document('waiting-on: [{who: owner, what: Review result}]');
  await writeFile(path.join(root, 'task.md'), source);
  await expect(
    replaceInspectedBacklogFile({
      root,
      file: 'task.md',
      original: source,
      contents: source.replace('who: owner', 'who: release'),
    }),
  ).rejects.toThrow('waiting-on-invalid-entry');
  expect(await readFile(path.join(root, 'task.md'), 'utf8')).toBe(source);
  expect(await readdir(root)).toEqual(['task.md']);
});

test('an unclosed proposed header cannot bypass repair admission', async () => {
  const root = await tempRoot('wait-unclosed-');
  const source = document('waiting-on: []');
  await writeFile(path.join(root, 'task.md'), source);
  await expect(
    replaceInspectedBacklogFile({
      root,
      file: 'task.md',
      original: source,
      contents: '---\nwaiting-on: [{who: release, what: Wrong}]\n',
    }),
  ).rejects.toThrow('document-frontmatter-unclosed');
  expect(await readFile(path.join(root, 'task.md'), 'utf8')).toBe(source);
});

test('unrelated automatic formatting cannot republish an invalid wait', async () => {
  const root = await tempRoot('wait-auto-repair-');
  const file = path.join(root, 'docs/backlog/planned/2026-11-05-review.md');
  await mkdir(path.dirname(file), { recursive: true });
  const source = document('waiting-on: [{kind: consumer, what: Review result}]').replace(
    'title: Review result',
    'title: "Review result"',
  );
  await writeFile(file, source);
  const report = await inspectBacklogContract({ root });
  expect(report.repairs.size).toBe(1);
  await expect(repairBacklogContract({ root, report })).rejects.toThrow(
    'waiting-on-invalid-entry',
  );
  expect(await readFile(file, 'utf8')).toBe(source);
});

test('valid waits pass stamp, append and collapsed participant writes', async () => {
  const root = await tempRoot('wait-valid-writer-');
  const file = path.join(root, 'task.md');
  await writeFile(file, document('waiting-on: [{who: session, what: Review result}]'));
  await stampDocument({ environment, file });
  expect(
    (await appendParticipant({ environment, file, fields, policy: 'own-private' }))
      .collapsed,
  ).toBeUndefined();
  expect(
    (await appendParticipant({ environment, file, fields, policy: 'own-private' }))
      .collapsed,
  ).toBe(true);
  expect(await readFile(file, 'utf8')).toContain(
    'waiting-on: [{who: session, what: Review result}]',
  );
});
