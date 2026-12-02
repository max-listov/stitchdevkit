import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { loadSelf } from '../../src/accountability/inspect.ts';
import { assertConsumerSdkDependencies } from '../../src/consumer-sdk-dependencies.ts';
import { findUndeclaredSdkImports } from '../../src/consumer-update/application-imports.ts';
import {
  DEVKIT_PACKAGE_NAME,
  requireExitZero,
  runFiniteCommand,
} from '../../src/index.ts';
import {
  CURRENT_PACKAGE_SUPPLY,
  PACKAGE_IMPORT_INVENTORY,
  PACKED_UPDATER_BIN,
} from '../../src/package-supply-contract.ts';
import {
  commitAndRemoveNpmUpdateBackup,
  createNpmUpdateBackup,
} from '../src/consumer-update/npm-update-backup.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import type { HostAppsProfile } from '../src/host-apps/profile.ts';

const tempRoot = temporaryRoots();
const SDK_DEP_NAME = 'example-sdk-dep';
const APP_DEP_NAME = 'example-app-dep';

const writeNested = async (file: string, content: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 60_000,
  });
  requireExitZero(result, `git ${args.join(' ')}`);
}

async function packTarball(
  workRoot: string,
  pkgDir: string,
  tarballName: string,
): Promise<{ bytes: Uint8Array; integrity: string }> {
  const packed = await runFiniteCommand({
    argv: ['bun', 'pm', 'pack', '--destination', workRoot, '--quiet'],
    cwd: pkgDir,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 60_000,
  });
  requireExitZero(packed, `pack ${tarballName}`);
  const bytes = new Uint8Array(await readFile(path.join(workRoot, tarballName)));
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  return { bytes, integrity };
}

async function startRegistryWithSdkDependencies(
  workRoot: string,
  devkitVersions: readonly string[],
): Promise<{ url: string; close: () => void }> {
  const packages = new Map<
    string,
    Map<
      string,
      { bytes: Uint8Array; integrity: string; dependencies: Record<string, string> }
    >
  >();

  for (const depName of [SDK_DEP_NAME, APP_DEP_NAME]) {
    const pkgDir = path.join(workRoot, `pkg-${depName}`);
    await writeNested(
      path.join(pkgDir, 'package.json'),
      `${JSON.stringify({ name: depName, version: '1.0.0', type: 'module', main: './index.js' })}\n`,
    );
    await writeFile(path.join(pkgDir, 'index.js'), `export const dep = '${depName}';\n`);
    const packed = await packTarball(workRoot, pkgDir, `${depName}-1.0.0.tgz`);
    packages.set(depName, new Map([['1.0.0', { ...packed, dependencies: {} }]]));
  }

  const devkitMap = new Map<
    string,
    { bytes: Uint8Array; integrity: string; dependencies: Record<string, string> }
  >();
  for (const version of devkitVersions) {
    const pkgDir = path.join(workRoot, `pkg-devkit-${version}`);
    await writeNested(
      path.join(pkgDir, 'package.json'),
      `${JSON.stringify({
        name: DEVKIT_PACKAGE_NAME,
        version,
        type: 'module',
        main: './index.js',
        entrypoints: { update: PACKED_UPDATER_BIN },
        devkitSupply: CURRENT_PACKAGE_SUPPLY,
        dependencies: { [SDK_DEP_NAME]: '1.0.0' },
      })}\n`,
    );
    await writeFile(
      path.join(pkgDir, 'index.js'),
      `export const version = '${version}';\n`,
    );
    await writeNested(
      path.join(pkgDir, 'lib/entrypoints/update.js'),
      '// updater stub\n',
    );
    await writeFile(
      path.join(pkgDir, PACKAGE_IMPORT_INVENTORY),
      `${JSON.stringify({ schema: 'devkit-package-imports/v1', imports: {} })}\n`,
    );
    const packed = await packTarball(
      workRoot,
      pkgDir,
      `${DEVKIT_PACKAGE_NAME}-${version}.tgz`,
    );
    devkitMap.set(version, {
      ...packed,
      dependencies: { [SDK_DEP_NAME]: '1.0.0' },
    });
  }
  packages.set(DEVKIT_PACKAGE_NAME, devkitMap);

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const base = `http://127.0.0.1:${server.port}`;
      const pkgName = url.pathname.slice(1);
      const versionMap = packages.get(pkgName);
      if (versionMap) {
        const versions: Record<string, unknown> = {};
        let latest = '';
        for (const [version, entry] of versionMap) {
          latest = version;
          versions[version] = {
            name: pkgName,
            version,
            dependencies: entry.dependencies,
            dist: {
              tarball: `${base}/tarballs/${pkgName}-${version}.tgz`,
              integrity: entry.integrity,
            },
          };
        }
        return Response.json({ name: pkgName, 'dist-tags': { latest }, versions });
      }
      const match = /^\/tarballs\/([a-z0-9-]+)-([0-9]+\.[0-9]+\.[0-9]+)\.tgz$/.exec(
        url.pathname,
      );
      const entry =
        match?.[1] && match[2] ? packages.get(match[1])?.get(match[2]) : undefined;
      return entry
        ? new Response(Buffer.from(entry.bytes), {
            headers: { 'content-type': 'application/gzip' },
          })
        : new Response('not found', { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) };
}

describe('devkit consumer-update npm backup isolation in Git repositories', () => {
  test('never scans moved node_modules backup as application code when judged: true, while refusing genuine undeclared imports', async () => {
    const workRoot = await tempRoot('consumer-npm-git-imports-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const registryRoot = path.join(workRoot, 'registry');
    const stateRoot = path.join(workRoot, 'state');
    const legacyArchiveRel = '.devkit/archives/stitchdevkit-0.294.1.tgz';
    await mkdir(stateRoot, { recursive: true });

    await writeNested(path.join(consumerRoot, '.gitignore'), 'node_modules/\n');
    await writeNested(
      path.join(consumerRoot, '.devkit/gate.json'),
      JSON.stringify({
        schemaVersion: 1,
        commands: ['bun --version'],
        attestationPath: '.devkit/gate-attestation.json',
      }),
    );
    await writeNested(
      path.join(consumerRoot, '.devkit/dependencies.json'),
      `${JSON.stringify({
        schemaVersion: 6,
        archive: legacyArchiveRel,
        packageFiles: ['package.json'],
        release: { version: '0.294.1' },
      })}\n`,
    );
    await writeNested(path.join(consumerRoot, legacyArchiveRel), 'legacy-archive-bytes');
    await writeNested(
      path.join(consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'example-git-consumer',
          private: true,
          dependencies: { [APP_DEP_NAME]: '1.0.0' },
          devDependencies: { [DEVKIT_PACKAGE_NAME]: `file:${legacyArchiveRel}` },
        },
        null,
        2,
      )}\n`,
    );
    await writeNested(
      path.join(consumerRoot, 'src/app.ts'),
      `import { dep } from '${APP_DEP_NAME}';\nexport const value = dep;\n`,
    );

    await runGit(consumerRoot, ['init']);
    await runGit(consumerRoot, ['config', 'user.name', 'Test User']);
    await runGit(consumerRoot, ['config', 'user.email', 'test@example.invalid']);
    await runGit(consumerRoot, ['add', '.']);
    await runGit(consumerRoot, ['commit', '-m', 'initial consumer']);

    /* Plant pre-existing installed node_modules containing a package that imports the SDK dependency. */
    await writeNested(
      path.join(consumerRoot, 'node_modules/prior-nested-pkg/package.json'),
      JSON.stringify({ name: 'prior-nested-pkg', version: '1.0.0' }),
    );
    await writeNested(
      path.join(consumerRoot, 'node_modules/prior-nested-pkg/index.js'),
      `import { dep } from '${SDK_DEP_NAME}';\nexport const leaked = dep;\n`,
    );

    /* Direct check: while a backup exists under .devkit/, findUndeclaredSdkImports runs with judged: true and ignores it. */
    const probeBackup = await createNpmUpdateBackup({
      consumerRoot,
      targetVersion: '0.296.0',
      files: [path.join(consumerRoot, 'package.json')],
      installRoots: [consumerRoot],
    });
    const probeModule = probeBackup.moduleTargets[0];
    expect(probeModule?.existed).toBe(true);
    expect(path.basename(probeModule?.backupPath ?? '')).toBe('node_modules');
    expect(await readFile(path.join(probeBackup.backupRoot, '.gitignore'), 'utf8')).toBe(
      '*\n',
    );
    if (probeModule) {
      await rename(probeModule.modulesPath, probeModule.backupPath);
      const scanDuringBackup = await findUndeclaredSdkImports({
        consumerRoot,
        sdkDependencies: { [SDK_DEP_NAME]: '1.0.0' },
      });
      expect(scanDuringBackup.judged).toBe(true);
      expect(scanDuringBackup.undeclared).toEqual([]);
      await rename(probeModule.backupPath, probeModule.modulesPath);
    }
    await commitAndRemoveNpmUpdateBackup(consumerRoot, probeBackup.backupRoot);

    const registry = await startRegistryWithSdkDependencies(registryRoot, [
      '0.296.0',
      '0.297.0',
    ]);
    const profile: HostAppsProfile = {
      schema: 'host-apps-profile/v1',
      mode: 'pm2',
      nodeId: 'test-node',
      environment: 'development',
      stateRoot,
      surfaceUpdateSource: {
        kind: 'github-releases',
        repository: 'example/stitchdevkit',
      },
    };
    const common = {
      readOriginProfile: async (): Promise<{
        status: 'missing';
        profilePath: string;
      }> => ({
        status: 'missing',
        profilePath: path.join(workRoot, 'missing-origin.json'),
      }),
      readProfile: async () => profile,
      npmRegistry: registry.url,
    };

    try {
      /* Positive control: origin-suite -> npm migration succeeds in a Git repo with judged: true. */
      const migrated = await runConsumerUpdate({
        ...common,
        request: { root: consumerRoot, version: '0.296.0' },
      });
      expect({ status: migrated.status, detail: migrated.detail }).toMatchObject({
        status: 'applied',
      });
      expect(migrated.npmRelease?.version).toBe('0.296.0');
      const sdkCheck = await assertConsumerSdkDependencies(await loadSelf(consumerRoot));
      expect(sdkCheck.status).toBe('passed');
      expect(sdkCheck.detail).not.toContain('were not judged');

      /* Negative control: a genuinely undeclared SDK import outside the backup is still refused and rolled back. */
      await writeNested(
        path.join(consumerRoot, 'src/undeclared.ts'),
        `import { dep } from '${SDK_DEP_NAME}';\nexport const bad = dep;\n`,
      );
      const refused = await runConsumerUpdate({
        ...common,
        request: { root: consumerRoot, version: '0.297.0' },
      });
      expect(refused.status).toBe('failed');
      expect(refused.detail).toContain('devkit-application-undeclared-import');
      expect(refused.detail).toContain('src/undeclared.ts');
      const rolledBackPkg = JSON.parse(
        await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
      );
      expect(rolledBackPkg.devDependencies[DEVKIT_PACKAGE_NAME]).toBe('0.296.0');

      /* Positive control: removing the undeclared import allows the npm -> npm update to succeed. */
      await rm(path.join(consumerRoot, 'src/undeclared.ts'), { force: true });
      const upgraded = await runConsumerUpdate({
        ...common,
        request: { root: consumerRoot, version: '0.297.0' },
      });
      expect(upgraded.status).toBe('applied');
      expect(upgraded.npmRelease?.version).toBe('0.297.0');
    } finally {
      registry.close();
    }
  });
});
