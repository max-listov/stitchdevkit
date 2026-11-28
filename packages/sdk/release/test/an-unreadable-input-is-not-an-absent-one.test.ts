import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { provenObjects } from '../src/engine/dependency-object-proof.ts';
import {
  readArtifactGateReceipt,
  readReleaseArtifactManifest,
  releaseArtifactGateReceiptFile,
  releaseArtifactManifestFile,
} from '../src/engine/release-artifact.ts';
import { runEpochProbe } from '../src/epochs/probe.ts';
import { reclaimNodeSurfaces } from '../src/host-apps/generations.ts';
import {
  ensureHostAppsStateRoot,
  resolveInstalledProfile,
} from '../src/host-apps/install/profile.ts';
import { retiredManagedCommandLinks } from '../src/host-apps/install/surface-binary.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { createMacosSystemJob } from '../src/runtime/driver/platform-ownership.ts';
import { createFileRuntimeOperationStore } from '../src/runtime/operation/operation-store.ts';
import {
  TRANSPORT_ARTIFACT_DIRECTORY,
  transportArtifactFiles,
} from '../src/transports/artifact-channel.ts';

const tempRoot = temporaryRoots();

/*
 * A read that fails is not a read that found nothing. Each reader here used to turn every
 * failure into the answer for "not there" — an empty listing, a missing script, no index, no
 * profile — so a permission fault or a path that is a file where a directory belongs passed
 * for an empty corner of the machine. Only `ENOENT` is absence; the same readers raise on
 * anything else, with the operating system's own error.
 *
 * A file where a directory (or a directory where a file) belongs fails for every user,
 * including one that is not subject to permission checks, so the failing input is the same
 * on every host.
 */
async function aFileAt(directory: string, name: string): Promise<string> {
  const file = path.join(directory, name);
  await writeFile(file, 'a file where a directory belongs');
  return file;
}

describe('a listing of a directory that is not there is empty; one that cannot be listed raises', () => {
  test('the staged transport artifact', async () => {
    const root = await tempRoot('devkit-transport-');
    expect(await transportArtifactFiles(root)).toEqual([]);
    await aFileAt(root, TRANSPORT_ARTIFACT_DIRECTORY);
    await expect(transportArtifactFiles(root)).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  test('the node surfaces a node keeps', async () => {
    const root = await tempRoot('devkit-surfaces-');
    expect(await reclaimNodeSurfaces({ libraryRoot: path.join(root, 'none') })).toEqual(
      [],
    );
    const library = await aFileAt(root, 'library');
    await expect(reclaimNodeSurfaces({ libraryRoot: library })).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
  });

  test('the command links of an install', async () => {
    const root = await tempRoot('devkit-bin-');
    const input = {
      libraryRoot: path.join(root, 'library'),
      currentCommands: new Set<string>(),
      multicallBinary: path.join(root, 'apps'),
    };
    expect(
      await retiredManagedCommandLinks({ ...input, binRoot: path.join(root, 'none') }),
    ).toEqual([]);
    await expect(
      retiredManagedCommandLinks({ ...input, binRoot: await aFileAt(root, 'bin') }),
    ).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});

describe('a file that is not there is absent; one that cannot be read raises', () => {
  test('the release artifact manifest and gate receipt', async () => {
    const root = await tempRoot('devkit-artifact-');
    await expect(readReleaseArtifactManifest(root)).rejects.toThrow(
      'release-artifact-manifest-missing',
    );
    expect(await readArtifactGateReceipt(root)).toBeNull();
    /* A directory where each file belongs: the read fails with EISDIR, which is not "missing". */
    await mkdir(releaseArtifactManifestFile(root), { recursive: true });
    await mkdir(releaseArtifactGateReceiptFile(root), { recursive: true });
    await expect(readReleaseArtifactManifest(root)).rejects.toMatchObject({
      code: 'EISDIR',
    });
    await expect(readArtifactGateReceipt(root)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  test('the index of a runtime operation request', async () => {
    const root = await tempRoot('devkit-operations-');
    const store = createFileRuntimeOperationStore(root);
    const requestId = randomUUID();
    expect(await store.findRequest(requestId)).toBeNull();
    await mkdir(
      path.join(root, 'runtime-owner', 'operations', 'requests', `${requestId}.txt`),
      { recursive: true },
    );
    await expect(store.findRequest(requestId)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  test('the newest manifest of proven dependency objects', async () => {
    const refs = await tempRoot('devkit-proven-');
    expect((await provenObjects({ refs, excludeSha: 'a'.repeat(40) })).size).toBe(0);
    /* The newest manifest is a directory: it is there, and it cannot be read, so nothing is proven from it. */
    await mkdir(path.join(refs, `${'b'.repeat(40)}.json.gz`));
    await expect(
      provenObjects({ refs, excludeSha: 'a'.repeat(40) }),
    ).rejects.toMatchObject({ code: 'EISDIR' });
  });

  test('a declared epoch probe script', async () => {
    const root = await tempRoot('devkit-probe-');
    const absent = await runEpochProbe({ script: 'probe.sh', projectRoot: root });
    expect(absent).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(absent)).toContain('probe-script-missing: probe.sh');
    await aFileAt(root, 'scripts');
    const unreadable = await runEpochProbe({
      script: 'scripts/probe.sh',
      projectRoot: root,
    });
    expect(unreadable).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(unreadable)).toContain('probe-script-unreadable');
    expect(JSON.stringify(unreadable)).not.toContain('probe-script-missing');
  });

  test('a macOS system job definition', async () => {
    const root = await tempRoot('devkit-system-');
    const owner = createMacosSystemJob({ systemRoot: root });
    expect(await owner('com.example.job')).toBeNull();
    await mkdir(path.join(root, 'LaunchDaemons'), { recursive: true });
    const plist = path.join(root, 'LaunchDaemons', 'com.example.job.plist');
    await writeFile(plist, '<plist/>');
    expect(await owner('com.example.job')).toEqual({
      evidence: 'macos-system-volume',
      packages: [],
      path: plist,
    });
    /* A file where the directory belongs: not "not defined here", and not an answer. */
    const elsewhere = await tempRoot('devkit-system-damaged-');
    await aFileAt(elsewhere, 'LaunchDaemons');
    await expect(
      createMacosSystemJob({ systemRoot: elsewhere })('com.example.job'),
    ).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});

describe('an installed node profile that cannot be read is not a machine with none', () => {
  async function node() {
    const targetRoot = await tempRoot('devkit-install-profile-');
    const paths = hostAppsPlatformPaths({
      platform: 'linux',
      targetRoot,
      homeDirectory: targetRoot,
    });
    const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    await ensureHostAppsStateRoot(paths.stateRoot, owner);
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    return paths;
  }
  const resolve = (paths: Awaited<ReturnType<typeof node>>) =>
    resolveInstalledProfile({
      installer: { packageRoot: '/unused', nodeId: 'node-a' },
      platform: 'linux',
      paths,
      version: '1.2.3',
    });

  test('a machine with no profile installs from the flags of the command', async () => {
    const paths = await node();
    expect((await resolve(paths)).identity.nodeId).toBe('node-a');
  });

  test('a profile the operating system will not read stops the install, and the install does not rebuild it from flags', async () => {
    const paths = await node();
    await mkdir(paths.profileFile);
    await expect(resolve(paths)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  test('a profile that is not JSON stops the install and names the file', async () => {
    const paths = await node();
    await writeFile(paths.profileFile, '{not json');
    await expect(resolve(paths)).rejects.toThrow(paths.profileFile);
  });
});
