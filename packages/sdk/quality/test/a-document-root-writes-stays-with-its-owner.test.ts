import { expect } from 'bun:test';
import { chmod, chown, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { replaceInspectedBacklogFile } from '../src/backlog-repair-file.ts';
import { rewriteDocument } from '../src/document-transaction.ts';

const tempRoot = temporaryRoots();
const privileged = testRequiring(needs.root());
/** The account `runUnprivileged` hands its program to. */
const OWNER = { uid: 65_534, gid: 65_534 };
const source = '---\ntitle: Original\n---\nBody.\n';
const transaction = path.resolve(import.meta.dir, '../src/document-transaction.ts');

async function ownedDocument() {
  const root = await tempRoot.under('/tmp', 'devkit-document-owner-');
  const file = path.join(root, 'task.md');
  await writeFile(file, source);
  await chmod(root, 0o755);
  await chmod(file, 0o644);
  for (const owned of [root, file]) await chown(owned, OWNER.uid, OWNER.gid);
  return { root, file };
}

async function expectOwned(file: string) {
  const { uid, gid, mode } = await stat(file);
  expect({ uid, gid, mode: mode & 0o777 }).toEqual({ ...OWNER, mode: 0o644 });
}

privileged('a document root rewrites or repairs stays with its owner', async () => {
  const { root, file } = await ownedDocument();
  await rewriteDocument({ file }, async () => ({ source, result: null }));
  await expectOwned(file);
  await replaceInspectedBacklogFile({
    root,
    file: 'task.md',
    original: source,
    contents: source.replace('Original', 'Repaired'),
  });
  await expectOwned(file);
});

privileged('the owner waits for a writer of root and writes after it', async () => {
  const { root, file } = await ownedDocument();
  const ready = path.join(await tempRoot('document-owner-ready-'), 'ready');
  const holder = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `import { rewriteDocument } from ${JSON.stringify(transaction)};
       await rewriteDocument({ file: ${JSON.stringify(file)} }, async ({ source }) => {
         await Bun.write(${JSON.stringify(ready)}, 'inside');
         await Bun.sleep(2_000);
         return { source: source + 'root\\n', result: null };
       });`,
    ],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' },
  );
  try {
    await untilRead(
      () => readTextOrNull(ready),
      (text) => text === 'inside',
    );
    const owner = await runUnprivileged(`
      import { rewriteDocument } from ${JSON.stringify(transaction)};
      const result = await rewriteDocument({ file: ${JSON.stringify(file)} }, async ({ source }) => ({
        source: source + 'owner\\n', result: 'written',
      }));
      console.log(JSON.stringify(result));`);
    expect(owner).toBe('written');
    expect(await holder.exited).toBe(0);
  } finally {
    await stopProcessGroup(holder);
  }
  expect(await readFile(file, 'utf8')).toBe(`${source}root\nowner\n`);
  expect(await readdir(root)).toEqual(['task.md']);
});
