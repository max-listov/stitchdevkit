import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../../release/src/devkit-cli.ts';
import { inspectDocumentHeaders } from '../src/document-header.ts';

const tempRoot = temporaryRoots();

const document = (...header: string[]) =>
  ['---', ...header, '---', '', '# A document', ''].join('\n');

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('document-headers-');
  await mkdir(path.join(root, '.git'));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

test('a value with a bare colon is refused with its line and the value in quotes', async () => {
  const root = await repository({
    'docs/bare.md': document('status: active', 'title: Settings: told, not asked'),
    'docs/quoted.md': document('title: "Settings: told, not asked"', 'status: active'),
    'docs/without.md': '# No header\n',
    'docs/backlog/inbox/2026-12-30-a-task.md': document('title: One: two'),
  });
  const out: string[] = [];
  const err: string[] = [];
  const check = (file: string) =>
    runDevkitCli({
      args: ['doc', 'check', file],
      cwd: root,
      stdout: (line) => void out.push(line),
      stderr: (line) => void err.push(line),
    });

  expect(await check('docs/bare.md')).toBe(1);
  expect(err.join('\n')).toContain('docs/bare.md:3 the header is not YAML');
  expect(err.join('\n')).toContain('title: "Settings: told, not asked"');
  expect(await check('docs/quoted.md')).toBe(0);
  expect(await check('docs/without.md')).toBe(0);

  const found = await inspectDocumentHeaders({ root });
  expect(found.map(({ file, line }) => `${file}:${line}`).sort()).toEqual([
    'docs/backlog/inbox/2026-12-30-a-task.md:2',
    'docs/bare.md:3',
  ]);
});

test('a header that quotes cannot mend is refused where it breaks', async () => {
  const root = await repository({
    'docs/list.md': document('title: A list', 'tags: [one, two', 'status: active'),
  });
  const [found, ...others] = await inspectDocumentHeaders({ root });
  expect(others).toEqual([]);
  expect(found?.message).toStartWith('the header is not YAML');
  expect(found?.message).not.toContain('put the value in quotes');
  expect(found?.line).toBeGreaterThan(2);
});
