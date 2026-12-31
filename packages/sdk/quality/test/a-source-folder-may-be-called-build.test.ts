import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectDocumentBlocks } from '../src/document-blocks-files.ts';
import { inspectOwnerLeaks } from '../src/owner-leaks.ts';
import { collectSourceFiles } from '../src/semantic-policy.ts';
import { findUnusedDependencies } from '../src/unused-dependencies.ts';

/*
 * Folders called `build`, `dist` or `vendor` were passed over by name, also where they held source
 * committed to Git, and the answer was green without a word about them. What is output is what Git
 * ignores; the name decides only in a tree without Git.
 */

const tempRoot = temporaryRoots();
const PRIVATE = 'QuietHarborLamp';

async function tree(files: Record<string, string>, git = true) {
  const root = await tempRoot('devkit-source-called-build-');
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  if (git) await requireProcess(['git', 'init', '--quiet'], root);
  const dictionary = path.join(await tempRoot('devkit-names-'), 'names.txt');
  await writeFile(dictionary, `${PRIVATE}\n`);
  const leaks = (paths?: string[]) =>
    inspectOwnerLeaks({
      root,
      privateNamesFile: dictionary,
      ...(paths === undefined ? {} : { paths }),
    });
  return { root, leaks };
}

const leak = `export const lamp = '${PRIVATE}';\n`;

describe('source in a folder called like build output', () => {
  test('is read by the leak check, committed or new, and output Git ignores is not', async () => {
    const { root, leaks } = await tree({
      '.gitignore': 'dist/\n',
      'src/build/rig.ts': leak,
      'vendor/patch.ts': leak,
      'dist/out.js': leak,
    });
    const found = async () => (await leaks()).findings.map(({ file }) => file);
    expect(await found()).toEqual(['src/build/rig.ts', 'vendor/patch.ts']);
    await requireProcess(['git', 'add', '.'], root);
    expect(await found()).toEqual(['src/build/rig.ts', 'vendor/patch.ts']);
  });

  test('is read when its folder is the one that is named, with Git and without', async () => {
    for (const git of [true, false]) {
      const { leaks } = await tree({ 'src/build/rig.ts': leak }, git);
      const report = await leaks(['src/build']);
      expect(report.findings.map(({ file }) => file)).toEqual(['src/build/rig.ts']);
    }
  });

  test('is passed over by its name only where there is no Git to ask', async () => {
    const { leaks } = await tree(
      { 'build/out.js': leak, 'src/a.ts': 'export {};\n' },
      false,
    );
    expect(await leaks()).toMatchObject({ status: 'clean', checkedFiles: 1 });
  });

  test('a named file is read wherever it lies, and one that is not read is said with the reason', async () => {
    const { root, leaks } = await tree({
      '.gitignore': 'dist/\n',
      'dist/out.js': leak,
      'bun.lock': '{}\n',
      'dist/out.js.map': '{}\n',
      'logo.bin': 'a\0b',
      'empty/node_modules/x.js': leak,
    });
    await symlink('dist/out.js', path.join(root, 'link.js'));
    const report = await leaks([
      'dist/out.js',
      'bun.lock',
      'dist/out.js.map',
      './logo.bin',
      'link.js',
      'empty',
    ]);
    expect(report.findings.map(({ file }) => file)).toEqual(['dist/out.js']);
    expect(report.unread).toEqual([
      { file: 'bun.lock', why: 'a lock file' },
      { file: 'dist/out.js.map', why: 'a source map' },
      { file: 'empty', why: 'no file of the source in it' },
      { file: 'link.js', why: 'a link: name the file it leads to' },
      { file: 'logo.bin', why: 'binary' },
    ]);
  });

  test('is read by the rules of the code, and generated code still is not', async () => {
    const { root } = await tree({
      '.gitignore': 'dist/\n',
      'src/build/rig.ts': 'export {};\n',
      'src/generated/client.ts': 'export {};\n',
      'dist/out.ts': 'export {};\n',
    });
    const files = await collectSourceFiles([root]);
    expect(files.map((file) => path.relative(root, file))).toEqual(['src/build/rig.ts']);
  });

  test('is read for its documents and for the packages it imports', async () => {
    const { root } = await tree({
      '.gitignore': 'dist/\n',
      'package.json': '{"name":"example","workspaces":["packages/*"]}\n',
      'packages/one/package.json': '{"name":"one","dependencies":{"left-pad":"1.0.0"}}\n',
      'packages/one/src/build/pad.ts': "import 'left-pad';\n",
      'docs/vendor/plan.md': '# Plan\n\n```chart\nnot json\n```\n',
      'docs/dist/plan.md': '# Plan\n\n```chart\nnot json\n```\n',
    });
    const blocks = await inspectDocumentBlocks({ root, documentationRoots: ['docs'] });
    expect(blocks.checkedFiles).toBe(1);
    expect(blocks.findings.map(({ file }) => file)).toEqual(['docs/vendor/plan.md']);
    const unused = await findUnusedDependencies({ workspaceRoot: root });
    expect(unused.flatMap((report) => report.unused)).toEqual([]);
  });
});
