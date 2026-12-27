import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { repairBacklogContract } from '../src/backlog-contract-repair.ts';
import { describeBacklogContract } from '../src/backlog-contract-report.ts';
import { statedTask } from './fixtures/stated-task.ts';

const tempRoot = temporaryRoots();
const closed = 'docs/backlog/done/2026-09-01-closed.md';
const open = 'docs/backlog/planned/2026-09-01-open.md';
const header = (status: string) =>
  `---\nstatus: ${status}\ntitle: "Example"\nupdated: 2026-09-01\nrelated: —\n---\n`;

async function fixture(writeStages?: string[]) {
  const root = await tempRoot('closed-header-');
  for (const [file, text] of [
    [closed, header('done')],
    [open, header('planned')],
  ]) {
    const target = path.join(root, file ?? '');
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, statedTask(target, text ?? ''));
  }
  if (writeStages) {
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'fixture/closed-header' },
        rules: { writeStages },
      }),
    );
  }
  return root;
}

test('immutable presentation stays named while default repair settles active headers', async () => {
  const root = await fixture();
  const before = await readFile(path.join(root, closed));
  const report = await inspectBacklogContract({ root });
  expect(report.findings.map((f) => [f.file, f.reason])).toEqual([
    [open, 'redundant-quotes'],
    [open, 'empty-reference-field'],
    [open, 'field-order'],
  ]);
  expect(report.unsettleable.map((f) => [f.file, f.reason])).toEqual([
    [closed, 'redundant-quotes'],
    [closed, 'empty-reference-field'],
    [closed, 'field-order'],
  ]);
  expect(await readFile(path.join(root, closed))).toEqual(before);
  const repair = await repairBacklogContract({ root, report });
  expect(repair.written).toEqual([open]);
  expect(repair.withheld).toEqual([closed]);
  expect(await readFile(path.join(root, closed))).toEqual(before);
  const after = await inspectBacklogContract({ root });
  expect(after.findings).toEqual([]);
  expect(describeBacklogContract(after)).toContain(`${closed}:1 field-order`);
});

test('an explicit writeStages declaration alone permits archive presentation repair', async () => {
  const root = await fixture(['done']);
  const before = await readFile(path.join(root, open));
  const report = await inspectBacklogContract({ root });
  const repair = await repairBacklogContract({ root, report });
  expect(repair.declared).toBe(true);
  expect(repair.written).toEqual([closed]);
  expect(repair.withheld).toEqual([open]);
  expect(await readFile(path.join(root, open))).toEqual(before);
  expect((await inspectBacklogContract({ root })).unsettleable).toEqual([]);
});

test('closed semantic corruption and new malformed records remain hard refusals', async () => {
  const root = await fixture();
  await writeFile(
    path.join(root, closed),
    '---\ntitle: Example\nstatus: done\nstatus: planned\n---\n',
  );
  await writeFile(path.join(root, open), statedTask(open, '---\ntitle: Example\n---\n'));
  const report = await inspectBacklogContract({ root });
  expect(
    report.findings.some(
      (f) => f.file === closed && f.reason === 'duplicate-frontmatter-key',
    ),
  ).toBe(true);
  expect(
    report.findings.some(
      (f) => f.file === open && f.reason === 'status-contradicts-directory',
    ),
  ).toBe(true);
  expect(report.unsettleable).toEqual([]);
});
