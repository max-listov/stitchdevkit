import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readInstalledConsumerUpdateController } from '../../src/consumer-update/owner-state.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { installedConsumerUpdateControllerFile } from '../src/consumer-update/controller-install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readNodeUpdateStatus } from '../src/node/update/status.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

/*
 * The node records the program that runs a consumer update, with its digest, and refuses a program
 * whose bytes differ: a runtime swapped under a consumer must not be taken for the installed one.
 * Replacing Bun on the node is not a swap, and left every consumer update refused until a newer
 * release arrived while `devkit update` reported the node current. The node installs the release
 * again, which is the one place the record is written.
 */
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function recordController(
  node: Awaited<ReturnType<typeof configured>>,
  worker: string,
) {
  const paths = hostAppsPlatformPaths({ targetRoot: node.targetRoot });
  const bin = paths.nodeReleaseExecutables.devkit;
  if (!bin) throw new Error('fixture node has no devkit command');
  await mkdir(path.dirname(bin), { recursive: true });
  await rm(bin, { force: true });
  await writeFile(bin, 'controller');
  const workerFile = path.join(node.root, 'bun');
  await writeFile(workerFile, worker);
  const file = installedConsumerUpdateControllerFile(paths);
  await mkdirExactMode(path.dirname(file), { mode: 0o700, recursive: true });
  await writeFileExactMode(
    file,
    `${JSON.stringify({
      schema: 'consumer-update-controller/v1',
      executable: await realpath(bin),
      digest: sha('controller'),
      version: '2.0.0',
      workerExecutable: workerFile,
      workerExecutableDigest: sha(worker),
    })}\n`,
    { mode: 0o600 },
  );
  return { paths, bin, workerFile, stateRoot: path.dirname(file) };
}

nodeUpdateTest(
  'a runtime replaced after the install is refused with its cause, and the next update records it again',
  async () => {
    const node = await configured();
    let installs = 0;
    const input = {
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: verified,
      apply: async ({ version }: { version: string }) => {
        installs += 1;
        await mkdir(path.join(node.libraryRoot, version), { recursive: true });
        await rm(path.join(node.libraryRoot, 'current'), { force: true });
        await symlink(
          path.join(node.libraryRoot, version),
          path.join(node.libraryRoot, 'current'),
        );
        return { ok: true, detail: 'installed' };
      },
    } satisfies Parameters<typeof runNodeUpdate>[0];
    expect((await runNodeUpdate(input)).status).toBe('updated');
    expect(installs).toBe(1);

    /* The control: the runtime is the one recorded, so the node is current and installs nothing. */
    const recorded = await recordController(node, 'bun 1.4.2');
    const context = { stateRoot: recorded.stateRoot, controllerBin: recorded.bin };
    expect((await readInstalledConsumerUpdateController(context)).version).toBe('2.0.0');
    expect((await runNodeUpdate(input)).status).toBe('current');
    expect(installs).toBe(1);

    /* Bun is replaced: the refusal says what differs and what records it, and a preview offers it. */
    await writeFile(recorded.workerFile, 'bun 1.4.3');
    const refusal = readInstalledConsumerUpdateController(context);
    await expect(refusal).rejects.toThrow(
      'independently installed worker runtime refused',
    );
    await expect(refusal).rejects.toThrow(sha('bun 1.4.3').slice(0, 12));
    await expect(refusal).rejects.toThrow(sha('bun 1.4.2').slice(0, 12));
    await expect(refusal).rejects.toThrow('devkit update');
    const preview = await runNodeUpdate({ ...input, request: { mode: 'check' } });
    expect(preview.status).toBe('available');
    expect(preview.detail).toContain('is installed again');
    expect(installs).toBe(1);

    /* The update installs the same release again; the installer is what writes the record. */
    const repaired = await runNodeUpdate(input);
    expect(repaired.status).toBe('updated');
    expect(repaired.detail).toContain('runtime was replaced after the node installed');
    expect(installs).toBe(2);
  },
);

nodeUpdateTest(
  'a record that is absent is not a replaced runtime, and the node is not installed again for it',
  async () => {
    const node = await configured();
    let installs = 0;
    const input = {
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: verified,
      apply: async ({ version }: { version: string }) => {
        installs += 1;
        await mkdir(path.join(node.libraryRoot, version), { recursive: true });
        await rm(path.join(node.libraryRoot, 'current'), { force: true });
        await symlink(
          path.join(node.libraryRoot, version),
          path.join(node.libraryRoot, 'current'),
        );
        return { ok: true, detail: 'installed' };
      },
    } satisfies Parameters<typeof runNodeUpdate>[0];
    await runNodeUpdate(input);
    expect((await runNodeUpdate(input)).status).toBe('current');
    expect(installs).toBe(1);
  },
);

nodeUpdateTest(
  'the node status names a controller whose runtime was replaced',
  async () => {
    const node = await configured();
    const input = {
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: verified,
      apply: async ({ version }: { version: string }) => {
        await mkdir(path.join(node.libraryRoot, version), { recursive: true });
        await rm(path.join(node.libraryRoot, 'current'), { force: true });
        await symlink(
          path.join(node.libraryRoot, version),
          path.join(node.libraryRoot, 'current'),
        );
        return { ok: true, detail: 'installed' };
      },
    } satisfies Parameters<typeof runNodeUpdate>[0];
    await runNodeUpdate(input);
    const recorded = await recordController(node, 'bun 1.4.2');
    const status = () =>
      readNodeUpdateStatus({ targetRoot: node.targetRoot, verify: verified });
    expect((await status()).consumerUpdateController).toEqual({ status: 'current' });
    await writeFile(recorded.workerFile, 'bun 1.4.3');
    const stale = (await status()).consumerUpdateController;
    expect(stale?.status).toBe('stale');
    expect(stale?.detail).toContain(sha('bun 1.4.3').slice(0, 12));
  },
);
