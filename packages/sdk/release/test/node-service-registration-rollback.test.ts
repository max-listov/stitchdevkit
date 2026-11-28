import { expect, test } from 'bun:test';
import {
  chmod,
  chown,
  lstat,
  mkdir,
  readFile,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { registerNodeObservationDeclaration } from '../src/node/observation/declaration.ts';
import { residentInstallTransaction } from '../src/node/resident/install-transaction.ts';
import { runtimeOwnerDeclarationFileIn } from '../src/runtime/owner/owner-declaration.ts';

const temp = temporaryRoots();

for (const alias of [false, true]) {
  test(`failed first install restores ${alias ? 'aliased' : 'plain'} shared configuration attributes and bytes`, async () => {
    const root = await temp.shortRoot('rr-');
    const targetRoot = path.join(root, 'node');
    const packageRoot = path.join(root, 'package');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const file = path.join(targetRoot, 'etc/wire.json');
    const target = alias ? path.join(targetRoot, 'etc/real-wire.json') : file;
    await mkdir(packageRoot, { recursive: true });
    await writeFile(path.join(packageRoot, 'package.json'), '{"version":"8.0.0"}');
    await mkdir(path.dirname(target), { recursive: true });
    const original = '{"marker":"preserve","services":{}}\n';
    await writeFileExactMode(target, original, { mode: 0o640 });
    if (process.getuid?.() === 0) await chown(target, 1234, 1235);
    const before = await lstat(target);
    if (alias) await symlink(path.basename(target), file);
    let candidateRestarts = 0;
    await expect(
      installHostApps({
        packageRoot,
        targetRoot,
        platform: 'linux',
        nodeId: 'fixture',
        activateSystemd: true,
        observationService: { nodeConfigFile: '/etc/wire.json', callers: ['fixture'] },
        runtimeOwnerService: {
          nodeConfigFile: '/etc/wire.json',
          callers: [
            { caller: 'fixture', scopes: ['runtime-read'], targets: ['fixture'] },
          ],
        },
        buildBinary: async (_source, destination) => {
          await writeFile(destination, '#!/bin/sh\nexit 0\n');
        },
        verifyCatalog: async () => {},
        verifyResident: async () => {
          throw new Error('required-reader-refused');
        },
        systemd: {
          run: async ({ args }) => {
            if (args[0] === 'restart') candidateRestarts++;
          },
          capture: async () => ({
            exitCode: 0,
            stdout: 'ActiveState=active\nMainPID=4242\n',
            stderr: '',
          }),
          readExecutable: async () =>
            path.join(paths.libraryRoot, '8.0.0/stitchdevkit-node'),
        },
      }),
    ).rejects.toThrow('required-reader-refused');
    expect(candidateRestarts).toBe(1);
    expect(
      await Bun.file(runtimeOwnerDeclarationFileIn(paths.serviceRoot)).exists(),
    ).toBeFalse();
    expect(await readFile(target, 'utf8')).toBe(original);
    const after = await lstat(target);
    expect([after.mode, after.uid, after.gid]).toEqual([
      before.mode,
      before.uid,
      before.gid,
    ]);
    expect((await lstat(file)).isSymbolicLink()).toBe(alias);
  });
}

async function sharedConfig() {
  const targetRoot = await temp('registration-fence-');
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
  const target = path.join(targetRoot, 'wire.json');
  const alias = path.join(targetRoot, 'wire-link.json');
  const original = '{"marker":"preserve","services":{}}\n';
  await writeFileExactMode(target, original, { mode: 0o640 });
  await symlink(path.basename(target), alias);
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await writeFile(paths.profileFile, 'previous profile');
  let managerCalls = 0;
  const transaction = residentInstallTransaction({
    paths,
    platform: 'linux',
    systemd: {
      run: async () => {
        managerCalls++;
      },
      capture: async () => {
        managerCalls++;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  });
  await transaction.begin([paths.profileFile]);
  transaction.beginSwitch();
  await writeFile(paths.profileFile, 'candidate profile');
  return {
    transaction,
    paths,
    target,
    alias,
    original,
    managerCalls: () => managerCalls,
  };
}

test('three service registrations undo in reverse on one canonical target before owned files', async () => {
  const node = await sharedConfig();
  for (const declarationPath of ['observation', 'owner', 'issuer'])
    await registerNodeObservationDeclaration({
      nodeConfigFile: node.alias,
      declarationPath,
      onRollback: node.transaction.beforeRestore,
    });
  expect((await Bun.file(node.target).json()).services.descriptors).toEqual([
    'observation',
    'owner',
    'issuer',
  ]);
  node.transaction.onRollback(async () => {
    expect(await readFile(node.target, 'utf8')).toBe(node.original);
  });
  // This fixture has no resident unit; only the file restoration is applicable.
  await node.transaction.recover();
  expect(await readFile(node.paths.profileFile, 'utf8')).toBe('previous profile');
  expect(await readFile(node.target, 'utf8')).toBe(node.original);
});

for (const mutation of ['bytes', 'mode', 'alias']) {
  test(`foreign ${mutation} changes refuse rollback before owned restore or manager effects`, async () => {
    const node = await sharedConfig();
    await registerNodeObservationDeclaration({
      nodeConfigFile: node.alias,
      declarationPath: 'owner',
      onRollback: node.transaction.beforeRestore,
    });
    if (mutation === 'bytes') await writeFile(node.target, '{"foreign":"preserved"}');
    if (mutation === 'mode') await chmod(node.target, 0o600);
    if (mutation === 'alias') {
      const foreign = path.join(path.dirname(node.target), 'foreign.json');
      await writeFile(foreign, 'foreign alias target');
      await unlink(node.alias);
      await symlink(path.basename(foreign), node.alias);
    }
    const before = await readFile(node.target);
    const attributes = await lstat(node.target);
    let rollbackCalls = 0;
    node.transaction.onRollback(async () => {
      rollbackCalls++;
    });
    await expect(node.transaction.recover()).rejects.toThrow(
      'wire-node-configuration-changed',
    );
    expect(await readFile(node.target)).toEqual(before);
    expect((await lstat(node.target)).mode).toBe(attributes.mode);
    expect(await readFile(node.paths.profileFile, 'utf8')).toBe('candidate profile');
    expect(rollbackCalls).toBe(0);
    expect(node.managerCalls()).toBe(0);
  });
}
