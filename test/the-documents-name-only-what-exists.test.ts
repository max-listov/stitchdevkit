import { describe, expect, test } from 'bun:test';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/*
 * A document under `docs/` and the READMEs is text in the present tense. What it points at must be
 * there: a link whose target moved, or a test named in a table after the test was deleted, is a
 * claim nobody can check without searching. Three questions are asked, each with a fact the
 * repository can answer: does a relative link resolve, does a named test file exist, and does the
 * README index every architecture document.
 */
const repositoryRoot = path.resolve(import.meta.dir, '..');
const LIVE_DOCUMENT_DIRECTORIES = ['docs/architecture', 'docs/decisions'];

async function markdownFiles(): Promise<string[]> {
  const found: string[] = ['README.md', 'CLAUDE.md'];
  for (const directory of LIVE_DOCUMENT_DIRECTORIES)
    for (const name of await readdir(path.join(repositoryRoot, directory)))
      if (name.endsWith('.md')) found.push(`${directory}/${name}`);
  for (const readme of [
    'packages/sdk/README.md',
    'packages/sdk/release/README.md',
    'packages/sdk/quality/README.md',
  ])
    found.push(readme);
  return found;
}

async function allTestFileNames(): Promise<Set<string>> {
  const names = new Set<string>();
  for (const entry of await readdir(repositoryRoot, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      const directory = path.relative(repositoryRoot, entry.parentPath);
      if (!directory.includes('node_modules')) names.add(entry.name);
    }
  }
  return names;
}

describe('the documents name only what exists', () => {
  test('every relative link in a live document resolves to a file', async () => {
    const broken: string[] = [];
    for (const file of await markdownFiles()) {
      const text = await readFile(path.join(repositoryRoot, file), 'utf8');
      for (const match of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
        const target = match[1] ?? '';
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const resolved = path.resolve(repositoryRoot, path.dirname(file), target);
        if (!(await stat(resolved).catch(() => null)))
          broken.push(`${file} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  test('every test file a live document names exists', async () => {
    const existing = await allTestFileNames();
    const missing: string[] = [];
    for (const file of await markdownFiles()) {
      const text = await readFile(path.join(repositoryRoot, file), 'utf8');
      for (const match of text.matchAll(/`([A-Za-z0-9_.-]+\.test\.ts)`/g)) {
        const name = match[1] ?? '';
        if (!existing.has(name)) missing.push(`${file} names ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test('the README indexes every architecture document', async () => {
    const readme = await readFile(path.join(repositoryRoot, 'README.md'), 'utf8');
    const unindexed = (await readdir(path.join(repositoryRoot, 'docs/architecture')))
      .filter((name) => name.endsWith('.md'))
      .filter((name) => !readme.includes(`docs/architecture/${name}`));
    expect(unindexed).toEqual([]);
  });
});
