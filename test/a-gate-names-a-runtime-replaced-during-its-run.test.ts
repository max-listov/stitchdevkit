import { expect, test } from 'bun:test';
import { chmod, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gateRuntimeRefusal, readGateRuntime } from '../scripts/gate-runtime.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/** A runtime that answers `--version` and nothing else. */
async function runtimeFile(file: string, version: string, note = ''): Promise<void> {
  await writeFile(file, `#!/bin/sh\n${note}echo ${version}\n`);
  await chmod(file, 0o755);
}

test('a runtime that stayed the same file is not refused', async () => {
  const bun = path.join(await tempRoot('gate-runtime-'), 'bun');
  await runtimeFile(bun, '1.4.4');
  const started = await readGateRuntime(bun);
  expect(started.version).toBe('1.4.4');
  expect(gateRuntimeRefusal(started, await readGateRuntime(bun))).toBeNull();
});

test('a runtime replaced by another file is refused with both versions and the moment', async () => {
  const root = await tempRoot('gate-runtime-');
  const bun = path.join(root, 'bun');
  await runtimeFile(bun, '1.4.4');
  const started = await readGateRuntime(bun);
  /* As an upgrade does it: a new file renamed over the name. */
  await runtimeFile(path.join(root, 'bun.next'), '1.4.5');
  await rename(path.join(root, 'bun.next'), bun);
  const ended = await readGateRuntime(bun);
  const refusal = gateRuntimeRefusal(started, ended);
  expect(refusal).toStartWith(
    `gate-runtime-replaced: ${started.executable} was Bun 1.4.4 when this run started and is Bun 1.4.5 now; the file changed at ${new Date(ended.changedAtMs).toISOString()}.`,
  );
  expect(refusal).toEndWith('Run the gates again.');
});

test('a runtime rewritten in place under the same version is still another runtime', async () => {
  const bun = path.join(await tempRoot('gate-runtime-'), 'bun');
  await runtimeFile(bun, '1.4.4');
  const started = await readGateRuntime(bun);
  await runtimeFile(bun, '1.4.4', '# rebuilt\n');
  const ended = await readGateRuntime(bun);
  expect(ended.inode).toBe(started.inode);
  expect(gateRuntimeRefusal(started, ended)).toContain(
    'was Bun 1.4.4 when this run started and is another file of Bun 1.4.4 now',
  );
});

test('a name that resolves to no runtime is refused before the stages', async () => {
  await expect(readGateRuntime(null)).rejects.toThrow('gate-runtime-unresolved');
});
