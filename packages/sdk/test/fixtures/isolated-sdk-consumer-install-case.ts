import { expect } from 'bun:test';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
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

/**
 * Give an installed file other bytes as a file of its own. An installed file is a second name of
 * the one in the install cache, and the cases of a test install from one cache: a write through the
 * name would change the installation of the case beside it.
 */
async function replaceInstalled(file: string, bytes: string | Uint8Array): Promise<void> {
  await rm(file);
  await writeFile(file, bytes);
}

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
  waitForWarmCache?: Promise<void>;
  onCacheWarmed?: () => void;
}): Promise<void> {
  const { root, socketRoot, archives, archivePath, linker, application } = input;
  const consumer = path.join(root, `${linker}-${application ?? 'none'}`);
  // Share one install cache across both parallel application sub-cases instead of
  // populating an empty per-consumer cache twice over HTTPS.
  const installPolicy = Bun.env.BUN_INSTALL_CACHE_DIR
    ? {}
    : { environmentWith: { BUN_INSTALL_CACHE_DIR: path.join(root, 'install-cache') } };
  let signaledWarm = false;
  const signalWarm = () => {
    if (!signaledWarm) {
      signaledWarm = true;
      input.onCacheWarmed?.();
    }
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
    if (input.waitForWarmCache) await input.waitForWarmCache;
    try {
      await requireProcess(
        ['bun', 'install', '--ignore-scripts', '--prefer-offline', '--linker', linker],
        consumer,
        installPolicy,
      );
    } finally {
      signalWarm();
    }
    await requireProcess(
      ['bun', 'install', '--ignore-scripts', '--prefer-offline', '--frozen-lockfile'],
      consumer,
      installPolicy,
    );
    const toolkit = await realpath(path.join(consumer, 'node_modules/stitchdevkit'));
    const inspect = async () =>
      inspectConsumerSdkDependencies(
        await loadSelf(consumer, { publicKeyPem: origin.publicKeyPem }),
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
    const [initialInspection, toolStitchkit, toolZod, consumerZod, probeOutput] =
      await Promise.all([
        inspect(),
        installedDependency('stitchkit', toolkit),
        realpath(Bun.resolveSync('zod', toolkit)),
        realpath(Bun.resolveSync('zod', consumer)),
        requireProcess(['bun', '--no-install', 'probe.ts'], consumer),
      ]);
    expect(initialInspection).toMatchObject({ status: 'passed', blocking: false });
    expect(toolStitchkit?.metadata.version).toBe(metadata.dependencies.stitchkit);
    /* The tool takes the project's Zod as a peer: the tool and the project resolve one copy. */
    expect(toolZod).toBe(consumerZod);
    expect(probeOutput).toBe('owned SDK graph executes');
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
      const [shadowMarker, shadowed] = await Promise.all([
        requireProcess(['bun', '--no-install', probe], consumer),
        inspect(),
      ]);
      expect(shadowMarker).toBe('foreign-tool-installation');
      expect(shadowed).toMatchObject({ status: 'failed', blocking: true });
      expect(shadowed.detail).toContain('owned-file-set-mismatch');
      await Promise.all([rm(path.dirname(shadow), { recursive: true }), rm(probe)]);
      expect(
        // tolerates: ENOENT confirms the shadow directory was removed before the next check.
        await lstat(path.dirname(shadow)).catch(() => null),
      ).toBeNull();
      expect(
        // tolerates: ENOENT confirms the shadow probe file was removed before the next check.
        await lstat(probe).catch(() => null),
      ).toBeNull();
    }
    expect((await inspect()).status).toBe('passed');
    const ownedFile = path.join(toolkit, 'src/command-error.js');
    const ownedBytes = await readFile(ownedFile);
    await replaceInstalled(ownedFile, 'export {};\n');
    expect((await inspect()).blocking).toBe(true);
    await replaceInstalled(ownedFile, ownedBytes);
    const manifest = path.join(toolkit, 'package.json');
    const manifestBytes = await readFile(manifest);
    const foreign = JSON.parse(manifestBytes.toString());
    foreign.dependencies.stitchkit = '0.108.1';
    await replaceInstalled(manifest, JSON.stringify(foreign));
    expect(await inspect()).toMatchObject({
      status: 'failed',
      blocking: true,
      detail: expect.stringContaining('owned-file-corrupt'),
    });
    await replaceInstalled(manifest, manifestBytes);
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
        ['bun', 'install', '--ignore-scripts', '--prefer-offline', '--linker', linker],
        consumer,
        installPolicy,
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
      // The isolated linker may give the overridden package a new store entry and leave the
      // old one beside it, so the installed tool is read where the consumer now links it.
      const overridden = await realpath(path.join(consumer, 'node_modules/stitchdevkit'));
      expect((await installedDependency('stitchkit', overridden))?.metadata.version).toBe(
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
    signalWarm();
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
  let markCacheWarmed = () => {};
  const cacheWarmed = new Promise<void>((resolve) => {
    markCacheWarmed = resolve;
  });
  const settled = await Promise.allSettled([
    ...(input.checkArchive
      ? [verifyPackedArchiveNativeContract(artifact.archivePath)]
      : []),
    verifyConsumerLinkerCase({
      root: input.root,
      socketRoot: input.socketRoot,
      archives,
      archivePath: artifact.archivePath,
      linker: input.linker,
      application: '0.108.1',
      onCacheWarmed: markCacheWarmed,
    }),
    verifyConsumerLinkerCase({
      root: input.root,
      socketRoot: input.socketRoot,
      archives,
      archivePath: artifact.archivePath,
      linker: input.linker,
      application: null,
      waitForWarmCache: cacheWarmed,
    }),
  ]);
  const failures = settled.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, 'isolated SDK consumer install cases failed');
  }
}
