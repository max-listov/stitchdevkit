import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  inspectPublicationPaths,
  inspectPublicationTree,
  type PublicationTreeScope,
} from '../scripts/publication-privacy.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const privateHome = ['', 'home', 'personal-account', 'private', 'x'].join('/');
const leak = `see ${privateHome}\n`;

/** Languages and places the repository has never named: the scan must not need to be told. */
const UNLISTED = ['src/engine.rs', 'tools/probe.py', 'bin/launcher', 'switch/main.go'];

async function write(root: string, file: string, contents: string | Uint8Array) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), contents);
}

async function repository() {
  const root = await tempRoot('publication-every-text-file-');
  const git = (...args: string[]) => requireProcess(['git', '-C', root, ...args], root);
  await git('init', '-q');
  await git('config', 'user.email', 'fixture-user@example.invalid');
  await git('config', 'user.name', 'fixture');
  for (const file of UNLISTED) await write(root, file, leak);
  await write(root, '.gitignore', 'build/\n');
  await write(root, 'build/out.txt', leak);
  await git('add', '--all');
  await git('commit', '-q', '-m', 'fixture');
  return root;
}

const files = (findings: readonly { file: string }[]) =>
  [...new Set(findings.map((finding) => finding.file))].sort();

test('the working tree is every file Git does not ignore, whatever its name', async () => {
  const root = await repository();
  await write(root, 'notes/draft.zig', leak);
  const findings = await inspectPublicationTree({ root, scope: 'working-tree' });
  expect(files(findings)).toEqual([...UNLISTED, 'notes/draft.zig'].sort());
  expect(findings.every((finding) => finding.scope === 'working-tree')).toBe(true);
});

test('the tracked scope reads the index, including a file the working tree lost', async () => {
  const root = await repository();
  await rm(path.join(root, 'src/engine.rs'));
  await write(root, 'notes/draft.zig', leak);
  const findings = await inspectPublicationTree({ root, scope: 'tracked' });
  expect(files(findings)).toEqual([...UNLISTED].sort());
  expect(findings.every((finding) => finding.scope === 'tracked')).toBe(true);
  expect(
    files(await inspectPublicationTree({ root, scope: 'working-tree' })),
  ).not.toContain('src/engine.rs');
});

const utf16 = (encoding: 'le' | 'be', text: string) => {
  const le = Buffer.from(`\ufeff${text}`, 'utf16le');
  return encoding === 'le' ? le : Buffer.from(le).swap16();
};

test('a Git tree reads UTF-16 by its byte order mark and names every other file with a NUL byte', async () => {
  const root = await repository();
  await write(root, 'docs/wide-le.txt', utf16('le', leak));
  await write(root, 'docs/wide-be.md', utf16('be', leak));
  await write(root, 'docs/nul.md', Buffer.from(`clean line\n\0${leak}`));
  await write(
    root,
    'assets/blob.dat',
    Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(leak)]),
  );
  await write(root, 'docs/clean-wide.txt', utf16('le', 'nothing private here\n'));
  const scopes: readonly PublicationTreeScope[] = ['working-tree', 'tracked'];
  for (const scope of scopes) {
    if (scope === 'tracked')
      await requireProcess(['git', '-C', root, 'add', '--all'], root);
    const findings = await inspectPublicationTree({ root, scope });
    const named = (file: string) =>
      findings.filter((finding) => finding.file === file).map((finding) => finding.rule);
    /* The leak in UTF-16 is found as the text it is, in either byte order. */
    expect(named('docs/wide-le.txt'), scope).toContain('non-synthetic Linux home path');
    expect(named('docs/wide-be.md'), scope).toContain('non-synthetic Linux home path');
    expect(named('docs/clean-wide.txt'), scope).toEqual([]);
    /* A NUL byte the scanner cannot read past is never passed over: it is named. */
    expect(named('docs/nul.md'), scope).toEqual(['binary bytes the scanner cannot read']);
    expect(named('assets/blob.dat'), scope).toEqual([
      'binary bytes the scanner cannot read',
    ]);
  }
  /* A file that is a binary on purpose is excused where it is, with its reason. */
  await rm(path.join(root, 'docs/nul.md'));
  for (const file of ['docs/wide-le.txt', 'docs/wide-be.md'])
    await rm(path.join(root, file));
  expect(
    files(
      await inspectPublicationTree({
        root,
        scope: 'working-tree',
        exemptions: [
          {
            file: 'assets/blob.dat',
            rule: 'binary bytes the scanner cannot read',
            because: 'a fixture of bytes no format describes',
          },
        ],
      }),
    ),
  ).toEqual([...UNLISTED].sort());
  await expect(
    inspectPublicationPaths({ root, paths: ['assets'], scope: 'packed' }),
  ).rejects.toThrow('no declared scanner for: assets/blob.dat');
  expect(
    files(await inspectPublicationPaths({ root, paths: ['docs'], scope: 'packed' })),
  ).toEqual([]);
});

test('a packed archive reads a file in an unlisted language as text', async () => {
  const root = await tempRoot('publication-every-packed-file-');
  for (const file of ['package/lib/engine.rs', 'package/bin/launcher'])
    await write(root, file, leak);
  await write(root, 'package/lib/clean.rs', 'fn main() {}\n');
  const findings = await inspectPublicationPaths({
    root,
    paths: ['package'],
    scope: 'packed',
  });
  expect(files(findings)).toEqual(['package/bin/launcher', 'package/lib/engine.rs']);
});
