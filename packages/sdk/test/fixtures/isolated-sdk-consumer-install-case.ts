import { expect } from 'bun:test';
import { cp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectNativeArtifact } from 'stitchkit/files/packaging';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import metadata from '../../package.json';
import { loadSelf } from '../../src/accountability/inspect.ts';
import { inspectConsumerSdkDependencies } from '../../src/consumer-sdk-dependencies.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { extractFrozenPackageArchive } from '../../src/frozen-package-archive.ts';
import { installedDependency } from '../../src/installed-dependency.ts';
import { assertPackedPackageContract } from '../../src/packed-package.ts';
import { packDevkitArtifact } from './packed-devkit.ts';
import { createTestOrigin, signedTestRecord } from './signed-origin.ts';

async function verifyPackedArchiveNativeContract(archivePath: string): Promise<void> {
  await assertPackedPackageContract({
    archivePath,
    expectedName: 'stitchdevkit',
    expectedVersion: metadata.version,
    expectedStitchkitVersion: metadata.dependencies.stitchkit,
  });
  const extracted = await extractFrozenPackageArchive({
    archivePath,
    expectedSha256: await fileSha256(archivePath),
  });
  try {
    expect(
      inspectNativeArtifact(
        await readFile(path.join(extracted.root, 'release/src/runtime.js')),
      ),
    ).toBe('no-loader');
    expect(
      inspectNativeArtifact(
        await readFile(path.join(extracted.root, 'release/src/terminal-core.js')),
      ),
    ).toBe('no-loader');
    const entrypoints = path.join(extracted.root, 'lib', 'entrypoints');
    const companions = await readdir(entrypoints);
    for (const target of ['darwin-arm64', 'darwin-x64']) {
      const named = companions.filter((name) =>
        new RegExp(`^${target}-[0-9a-f]{16}\\.node$`).test(name),
      );
      expect(named).toHaveLength(1);
      expect(
        (await readFile(path.join(entrypoints, named[0] ?? '-'))).byteLength,
      ).toBeGreaterThan(0);
    }
  } finally {
    await extracted.scratch.release();
  }
}

async function verifyConsumerLinkerCase(input: {
  root: string;
  socketRoot: string;
  archives: string;
  archivePath: string;
  linker: 'hoisted' | 'isolated';
  application: string | null;
}): Promise<void> {
  const { root, socketRoot, archives, archivePath, linker, application } = input;
  const consumer = path.join(root, `${linker}-${application ?? 'none'}`);
  const environmentWith = {
    BUN_INSTALL_CACHE_DIR: path.join(consumer, 'install-cache'),
  };
  try {
    console.log(
      JSON.stringify({ fixtureStage: 'sdk-linker-install', linker, application }),
    );
    await mkdir(consumer);
    await cp(archives, path.join(consumer, 'vendor'), { recursive: true });
    await mkdir(path.join(consumer, '.devkit'));
    await writeFile(
      path.join(consumer, '.devkit/gate.json'),
      JSON.stringify({ schemaVersion: 1, commands: ['bun --version'] }),
    );
    const origin = await createTestOrigin();
    const archiveName = path.basename(archivePath);
    await writeFile(
      path.join(consumer, '.devkit/dependencies.json'),
      JSON.stringify({
        schemaVersion: 6,
        release: signedTestRecord(origin, {
          version: metadata.version,
          archiveName,
          archiveBytes: await Bun.file(
            path.join(consumer, 'vendor', archiveName),
          ).bytes(),
        }),
        archive: `vendor/${archiveName}`,
        packageFiles: ['package.json'],
      }),
    );
    await writeFile(
      path.join(consumer, 'package.json'),
      JSON.stringify({
        name: 'isolated-sdk-consumer',
        type: 'module',
        dependencies: {
          stitchdevkit: `file:${path.join(consumer, 'vendor', archiveName)}`,
          // Zod is the SDK's application-provided peer under either linker.
          zod: '4.6.7',
          ...(application && { stitchkit: application }),
        },
      }),
    );
    await requireProcess(
      ['bun', 'install', '--ignore-scripts', '--backend', 'copyfile', '--linker', linker],
      consumer,
      { environmentWith },
    );
    await requireProcess(
      [
        'bun',
        'install',
        '--ignore-scripts',
        '--backend',
        'copyfile',
        '--frozen-lockfile',
      ],
      consumer,
      { environmentWith },
    );
    const toolkit = await realpath(path.join(consumer, 'node_modules/stitchdevkit'));
    const inspect = async () =>
      inspectConsumerSdkDependencies(
        await loadSelf(consumer, { publicKeyPem: origin.publicKeyPem }),
      );
    expect(await inspect()).toMatchObject({ status: 'passed', blocking: false });
    const toolStitchkit = await installedDependency('stitchkit', toolkit);
    expect(toolStitchkit?.metadata.version).toBe(metadata.dependencies.stitchkit);
    /* The tool takes the project's Zod as a peer: the tool and the project resolve one copy. */
    expect(await realpath(Bun.resolveSync('zod', toolkit))).toBe(
      await realpath(Bun.resolveSync('zod', consumer)),
    );
    await writeFile(
      path.join(consumer, 'probe.ts'),
      `
import assert from 'node:assert/strict';
import path from 'node:path';
import {commandText, runFiniteCommand} from 'stitchdevkit';
import {createApplicationStatePublisher} from 'stitchdevkit/runtime';
import {defineManagedApplicationRelease} from 'stitchdevkit/release';
import {inspectTaskRelationGraph} from 'stitchdevkit/quality/backlog';
const root=${JSON.stringify(toolkit)};
const {default:ky,HTTPError}=await import(Bun.resolveSync('ky',root));
for(const specifier of ['zod','zod/v3','zod/v4']) {
 const module=await import(Bun.resolveSync(specifier,root));
 assert.equal(typeof module.default.object,'function');
}
const {UnixClientTransportError}=await import(Bun.resolveSync('stitchkit/server',root));
const {NativeCommandError}=await import(Bun.resolveSync('stitchkit/process',root));
const {translateNativeCommandError}=await import(path.join(root,'src/command-error.js'));
const error=new NativeCommandError('COMMAND_CLEANUP','control');
try{translateNativeCommandError(error,'control');}catch(thrown){assert.equal(thrown,error);assert.ok(thrown instanceof NativeCommandError);assert.equal(thrown.code,'COMMAND_CLEANUP');}
const {createWireClient,WireClientError}=await import(Bun.resolveSync('@stitchwire/client',root));
assert.equal(typeof ky,'function');assert.equal(typeof HTTPError,'function');
assert.equal(typeof defineManagedApplicationRelease,'function');assert.equal(typeof createApplicationStatePublisher,'function');assert.equal(typeof inspectTaskRelationGraph,'function');
const result=await runFiniteCommand({argv:[process.execPath,'-e','console.log("tool-owned")'],environment:'ambient',descendants:'terminate-after-leader',output:{capture:{maxBytes:4096}},timeoutMs:10000});
assert.equal(commandText(result,'stdout',{trim:true}),'tool-owned');
const wire=createWireClient({socketPath:${JSON.stringify(path.join(socketRoot, 'absent-wire.sock'))},openTimeoutMs:30});
try {
 const failure=await wire.status().catch(error=>error);
 assert.ok(failure instanceof WireClientError);assert.equal(failure.code,'unavailable');assert.ok(failure.cause instanceof UnixClientTransportError);
 ${application ? "const {UnixClientTransportError:Foreign}=await import('stitchkit/server');assert.equal(failure.cause instanceof Foreign,false);" : ''}
} finally { wire.close(); }
console.log('owned SDK graph executes');
`,
    );
    expect(await requireProcess(['bun', '--no-install', 'probe.ts'], consumer)).toBe(
      'owned SDK graph executes',
    );
    for (const relative of ['src', 'release/src', 'quality/src', 'lib']) {
      const directory = path.join(toolkit, relative);
      const shadow = path.join(directory, 'node_modules/stitchkit');
      await mkdir(shadow, { recursive: true });
      await writeFile(
        path.join(shadow, 'package.json'),
        JSON.stringify({
          name: 'stitchkit',
          type: 'module',
          exports: { './server': './server.js' },
        }),
      );
      await writeFile(
        path.join(shadow, 'server.js'),
        "export const marker='foreign-tool-installation';\n",
      );
      const probe = path.join(directory, 'shadow-control.js');
      await writeFile(
        probe,
        "import {marker} from 'stitchkit/server';console.log(marker);\n",
      );
      // A fresh process confirms the closer installation really changes ordinary bare resolution.
      expect(await requireProcess(['bun', '--no-install', probe], consumer)).toBe(
        'foreign-tool-installation',
      );
      const shadowed = await inspect();
      expect(shadowed).toMatchObject({ status: 'failed', blocking: true });
      expect(shadowed.detail).toContain('owned-file-set-mismatch');
      await rm(path.dirname(shadow), { recursive: true });
      await rm(probe);
      expect((await inspect()).status).toBe('passed');
    }
    const ownedFile = path.join(toolkit, 'src/command-error.js');
    const ownedBytes = await readFile(ownedFile);
    await writeFile(ownedFile, 'export {};\n');
    expect((await inspect()).blocking).toBe(true);
    await writeFile(ownedFile, ownedBytes);
    const manifest = path.join(toolkit, 'package.json');
    const manifestBytes = await readFile(manifest);
    const foreign = JSON.parse(manifestBytes.toString());
    foreign.dependencies.stitchkit = '0.108.1';
    await writeFile(manifest, JSON.stringify(foreign));
    expect(await inspect()).toMatchObject({
      status: 'failed',
      blocking: true,
      detail: expect.stringContaining('owned-file-corrupt'),
    });
    await writeFile(manifest, manifestBytes);
    const dependencyEntry = Bun.resolveSync('stitchkit/server', toolkit);
    const entryBytes = await readFile(dependencyEntry);
    await rm(dependencyEntry);
    expect((await inspect()).blocking).toBe(true);
    await writeFile(dependencyEntry, entryBytes);
    expect((await inspect()).status).toBe('passed');
    if (application) {
      const manifestPath = path.join(consumer, 'package.json');
      const consumerManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      consumerManifest.overrides = { stitchkit: application, ky: '1.10.0' };
      await writeFile(manifestPath, JSON.stringify(consumerManifest));
      await requireProcess(
        [
          'bun',
          'install',
          '--ignore-scripts',
          '--backend',
          'copyfile',
          '--linker',
          linker,
        ],
        consumer,
        { environmentWith },
      );
      const refused = await inspect();
      expect(refused).toMatchObject({ status: 'failed', blocking: true });
      // The refusal names the manifest and key that force the tool's dependencies away.
      expect(refused.detail).toContain(`devkit-sdk-dependency-override: ${manifestPath}`);
      expect(refused.detail).toContain('overrides["stitchkit"]');
      // Bun 1.4.4 applies root overrides under both linkers. Clearing the manifest
      // does not repair the installed graph, so the pin check must still refuse it.
      delete consumerManifest.overrides;
      await writeFile(manifestPath, JSON.stringify(consumerManifest));
      const afterwards = await inspect();
      expect((await installedDependency('stitchkit', toolkit))?.metadata.version).toBe(
        application,
      );
      expect(afterwards).toMatchObject({ status: 'failed', blocking: true });
      expect(afterwards.detail).toContain('dependency-version-mismatch');
    }
  } catch (cause) {
    console.error(
      `SDK isolation control failed for ${linker}, application ${application ?? 'none'}`,
      cause,
    );
    throw cause;
  } finally {
    // Each case has finished all of its byte/class/error/shadow controls.
    // The next linker/application case needs the original archive, not this install.
    await rm(consumer, { recursive: true, force: true });
  }
}

export async function verifyIsolatedSdkConsumerInstall(input: {
  root: string;
  socketRoot: string;
  linker: 'hoisted' | 'isolated';
  checkArchive: boolean;
}): Promise<void> {
  const archives = path.join(input.root, 'archives');
  const artifact = await packDevkitArtifact(archives);
  if (input.checkArchive) await verifyPackedArchiveNativeContract(artifact.archivePath);
  const settled = await Promise.allSettled(
    [null, '0.108.1'].map((application) =>
      verifyConsumerLinkerCase({
        root: input.root,
        socketRoot: input.socketRoot,
        archives,
        archivePath: artifact.archivePath,
        linker: input.linker,
        application,
      }),
    ),
  );
  const failures = settled.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, 'isolated SDK consumer install cases failed');
  }
}
