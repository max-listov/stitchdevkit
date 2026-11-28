import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type TaskFootprint, TaskFootprintSchema } from 'stitchdevkit/quality/backlog';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { inspectTaskFootprint } from '../src/backlog-task-footprint.ts';
import { DEFAULT_FIELD_ORDER } from '../src/repository-layout-schema.ts';

const tempRoot = temporaryRoots();

const declaration: TaskFootprint = {
  paths: ['packages/domain/**', 'scripts/check.ts'],
  ignoredFiles: 'exclude-git-ignored',
};
const task = (field: string) => `---\ntitle: example\n${field}\n---\n`;

test('the real backlog inspector diagnoses the field without rewriting the task', async () => {
  const root = await tempRoot('backlog-footprint-');
  const file = 'docs/backlog/inbox/2026-09-27-footprint.md';
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  for (const field of [
    '',
    `footprint: ${JSON.stringify(declaration)}`,
    'footprint: {"paths":["../escape"],"ignoredFiles":"exclude-git-ignored"}',
  ]) {
    const bytes = task(`status: inbox\n${field}`);
    await writeFile(path.join(root, file), bytes);
    const report = await inspectBacklogContract({ root });
    const findings = report.findings.filter((finding) =>
      finding.reason.startsWith('task-footprint'),
    );
    if (field.includes('../escape'))
      expect(findings).toEqual([
        expect.objectContaining({
          file,
          line: 4,
          token: 'footprint.paths.0',
          reason: 'task-footprint-invalid',
          repairable: false,
        }),
      ]);
    else expect(findings).toEqual([]);
    expect(
      report.findings.some(
        (finding) =>
          finding.token === 'footprint' && finding.reason !== 'task-footprint-invalid',
      ),
    ).toBe(false);
    expect(await readFile(path.join(root, file), 'utf8')).toBe(bytes);
  }
});

test('the optional footprint is one browser-safe exported contract', async () => {
  expect(TaskFootprintSchema.parse(declaration)).toEqual(declaration);
  expect(inspectTaskFootprint('task.md', task(''))).toEqual([]);
  expect(
    inspectTaskFootprint('task.md', task(`footprint: ${JSON.stringify(declaration)}`)),
  ).toEqual([]);
  expect(DEFAULT_FIELD_ORDER).toContain('footprint');
});

test('unsafe paths are refused at their exact field without normalization', () => {
  for (const value of [
    '',
    '.',
    '..',
    '/',
    '/srv/a',
    '**',
    '/**',
    './x',
    '../x',
    'a/../x',
    'a/./x',
    'a//x',
    'a/',
    '.git',
    'x/.GiT/config',
    'C:/x',
    'C:x',
    'a\\b',
    'a*',
    'a/?',
    'a/[b]',
    'a/{b}',
    'a/**/b',
    'a/**/**',
    'a\nb',
    `a${String.fromCharCode(0)}b`,
    'x'.repeat(513),
  ]) {
    const data = { ...declaration, paths: [value] };
    expect(TaskFootprintSchema.safeParse(data).success).toBe(false);
    expect(
      inspectTaskFootprint('task.md', task(`footprint: ${JSON.stringify(data)}`))[0],
    ).toMatchObject({
      file: 'task.md',
      line: 3,
      token: 'footprint.paths.0',
      reason: 'task-footprint-invalid',
    });
  }
});

test('bounds, unknown fields, ignored-file policy and JSON syntax are explicit', () => {
  for (const data of [
    null,
    {},
    { ...declaration, extra: true },
    { paths: ['src'] },
    { ...declaration, ignoredFiles: 'include' },
    { ...declaration, paths: [] },
    { ...declaration, paths: Array(65).fill('src') },
  ]) {
    expect(TaskFootprintSchema.safeParse(data).success).toBe(false);
  }
  expect(
    TaskFootprintSchema.safeParse({
      ...declaration,
      paths: Array(64).fill('x'.repeat(512)),
    }).success,
  ).toBe(true);
  for (const raw of ['', '{broken}', '{paths: [src]}', 'null']) {
    expect(inspectTaskFootprint('task.md', task(`footprint: ${raw}`))).not.toEqual([]);
  }
  expect(inspectTaskFootprint('task.md', task('footprint: {broken}'))[0]?.reason).toBe(
    'task-footprint-invalid-json',
  );
  // Static declarations do not resolve symlinks or pretend to prove who changed a file.
  expect(
    TaskFootprintSchema.safeParse({
      ...declaration,
      paths: ['link/to/file', '.gitignore', 'src/a.ts'],
    }).success,
  ).toBe(true);
});
