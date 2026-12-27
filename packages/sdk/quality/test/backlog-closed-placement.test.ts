import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { repairBacklogContract } from '../src/backlog-contract-repair.ts';

const tempRoot = temporaryRoots();
async function fixture(stage: 'done' | 'inbox') {
  const root = await tempRoot('closed-placement-');
  const file = path.join(root, `docs/backlog/${stage}/2026-09-01-example.md`);
  const bytes = Buffer.from(
    `---\ntitle: Example\ndescription: It is broken\nstatus: ${stage}\ncreated: 2026-09-01\nupdated: 2026-09-01\nimplementation-repository: owner/self\n---\n`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return { root, file, bytes };
}

test('done placement tautology is historical and repair preserves exact archived bytes', async () => {
  const f = await fixture('done');
  const report = await inspectBacklogContract({
    root: f.root,
    repositoryKey: 'owner/self',
  });
  expect(report.findings).toEqual([]);
  expect(report.unsettleable.map((finding) => finding.reason)).toEqual([
    'implementation-repository-is-this-repository',
  ]);
  await repairBacklogContract({ root: f.root, report });
  expect(await readFile(f.file)).toEqual(f.bytes);
});

test('active placement tautology remains an actionable refusal', async () => {
  const f = await fixture('inbox');
  const report = await inspectBacklogContract({
    root: f.root,
    repositoryKey: 'owner/self',
  });
  expect(report.findings.map((finding) => finding.reason)).toEqual([
    'implementation-repository-is-this-repository',
  ]);
  expect(report.unsettleable).toEqual([]);
});
