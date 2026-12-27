import { expect, test } from 'bun:test';
import { appendFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { refuseBuildPath } from 'stitchdevkit/release/installable';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const roots = temporaryRoots();
const FOLDER = '/srv/builder/checkout';

test('a file that names the folder of the build is refused in both encodings', async () => {
  const root = await roots('build-path-');
  for (const encoding of ['utf8', 'utf16le'] as const) {
    const file = path.join(root, encoding);
    await writeFile(file, Buffer.from(`\0before ${FOLDER}/src/a.ts after`, encoding));
    await expect(
      refuseBuildPath({ path: file, folders: [FOLDER] }),
    ).rejects.toMatchObject({
      code: 'installable-release-build-path',
      message: `${file} names ${FOLDER}, a folder of the computer it was built on`,
    });
    await refuseBuildPath({ path: file, folders: ['/srv/somebody'] });
  }
});

test('a program built by root does not name /root, and one that names a file there does', async () => {
  const root = await roots('build-path-root-');
  const program = path.join(root, 'tool');
  await writeFile(path.join(root, 'tool.ts'), 'console.log(import.meta.path);\n');
  const built = await runProcess(
    [process.execPath, 'build', '--compile', 'tool.ts', '--outfile', program],
    root,
  );
  expect(built.exitCode, built.stderr).toBe(0);
  /* Bun puts this folder into every program, so without it the test would prove nothing. */
  expect((await runProcess([program], root)).stdout).toContain('/$bunfs/root/tool');
  await refuseBuildPath({ path: program, folders: ['/root'] });
  await appendFile(program, '"/root/project/tool.ts"');
  await expect(
    refuseBuildPath({ path: program, folders: ['/root'] }),
  ).rejects.toMatchObject({ code: 'installable-release-build-path' });
});

test('a folder is found by its whole name, whatever stands before it', async () => {
  const root = await roots('build-path-names-');
  const file = path.join(root, 'tool');
  for (const encoding of ['utf8', 'utf16le'] as const) {
    const say = async (text: string) =>
      await writeFile(file, Buffer.from(text, encoding));
    for (const text of [
      '/$bunfs/root/tool',
      'B:/~BUN/root/',
      '/rootdir/',
      '/coll/root.res',
      '/root-ca/',
    ]) {
      await say(text);
      await refuseBuildPath({ path: file, folders: ['/root'] });
    }
    for (const text of [
      '-I/root/include',
      'cd /root',
      'in /root.',
      '/$bunfs/root/tool /root/tool',
      'file:///root/tool',
    ]) {
      await say(text);
      await expect(
        refuseBuildPath({ path: file, folders: ['/root'] }),
        text,
      ).rejects.toMatchObject({ code: 'installable-release-build-path' });
    }
  }
});

test('an app is searched with everything in it, its links included', async () => {
  const app = path.join(await roots('build-path-app-'), 'Demo.app');
  await mkdir(path.join(app, 'Contents/.hidden'), { recursive: true });
  await writeFile(path.join(app, 'Contents/Info.plist'), 'clean');
  await refuseBuildPath({ path: app, folders: [FOLDER] });
  await symlink(`${FOLDER}/lib`, path.join(app, 'Contents/.hidden/lib'));
  await expect(refuseBuildPath({ path: app, folders: [FOLDER] })).rejects.toThrow(
    'hidden/lib',
  );
});

test('a call that could never refuse is refused itself', async () => {
  for (const folders of [[], ['/']])
    await expect(
      refuseBuildPath({ path: import.meta.path, folders }),
    ).rejects.toMatchObject({
      code: 'installable-release-declaration-invalid',
    });
});
