import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readBoundedRegularFileOrNull } from '../../src/bounded-file.ts';
import { checkChangelogs } from '../src/changelog-check.ts';

/*
 * The release engine reads a changelog strictly and refuses at the release, after the gates were
 * green. The check reads the repository's changelog and every workspace package's with the same
 * reader, so the line is named while it is still an edit; a changelog in a directory that is not a
 * package of the repository is nobody's release and is not read.
 */

const tempRoot = temporaryRoots();

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('changelog-check-');
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}

const WORKSPACE = '{"name":"fixture","private":true,"workspaces":["packages/*"]}';

test('changelogs the engine reads pass, and a duplicated version is named by file and line', async () => {
  const good = await repository({
    'package.json': WORKSPACE,
    'CHANGELOG.md': '# Changelog\n\n## 1.1.0\n\n- Second.\n\n## 1.0.0\n\n- First.\n',
    'packages/app/package.json': '{"name":"app"}',
    'packages/app/CHANGELOG.md': '# Changelog\n\n## 0.1.0 — 2026-12-02\n\n- Start.\n',
  });
  expect(await checkChangelogs(good)).toEqual({ files: 2, findings: [] });

  const bad = await repository({
    'package.json': WORKSPACE,
    'packages/app/package.json': '{"name":"app"}',
    'packages/app/CHANGELOG.md':
      '# Changelog\n\n## 1.0.0\n\n- First.\n\n## 1.0.0\n\n- Again.\n',
    'scratch/CHANGELOG.md': '## 1.0.0\n## 1.0.0\n',
  });
  const refused = await checkChangelogs(bad);
  expect(refused.files).toBe(1);
  expect(refused.findings).toHaveLength(1);
  expect(refused.findings[0]).toMatchObject({
    file: 'packages/app/CHANGELOG.md',
    line: 7,
  });
  expect(refused.findings[0]?.message).toStartWith('duplicate-version (1.0.0)');

  expect(
    await checkChangelogs(await repository({ 'README.md': 'no changelog' })),
  ).toEqual({
    files: 0,
    findings: [],
  });
});

test('a changelog of many years is read whole, and a file over a limit is refused with both numbers', async () => {
  const history = Array.from(
    { length: 12_000 },
    (_, index) => `## 1.${12_000 - index}.0\n\n- ${'What changed. '.repeat(7)}\n`,
  ).join('\n');
  const root = await repository({
    'package.json': WORKSPACE,
    'CHANGELOG.md': `# Changelog\n\n${history}`,
  });
  const file = path.join(root, 'CHANGELOG.md');
  const { size } = Bun.file(file);
  expect(size).toBeGreaterThan(1_048_576);
  expect(await checkChangelogs(root)).toEqual({ files: 1, findings: [] });
  await expect(readBoundedRegularFileOrNull(file)).rejects.toThrow(
    `${file} is ${size} bytes, over the limit of 1048576`,
  );
});
