import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import type { HostAppsProfile } from '../src/host-apps/profile.ts';
import {
  type LocalNpmRegistry,
  startLocalNpmRegistry,
} from './fixtures/npm-release-registry.ts';

const tempRoot = temporaryRoots();

function makeGithubHostProfile(stateRoot: string): HostAppsProfile {
  return {
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'test-node',
    environment: 'development',
    stateRoot,
    surfaceUpdateSource: { kind: 'github-releases', repository: 'example/stitchdevkit' },
  };
}

function makeUpdateInput(
  workRoot: string,
  stateRoot: string,
  registry: LocalNpmRegistry,
  headVersion: string,
) {
  return {
    readOriginProfile: async (): Promise<{ status: 'missing'; profilePath: string }> => ({
      status: 'missing',
      profilePath: path.join(workRoot, 'missing-origin.json'),
    }),
    readProfile: async () => makeGithubHostProfile(stateRoot),
    readGithubHead: registry.githubHead(headVersion),
    npmRegistry: registry.url,
  };
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function packLocalTarball(input: {
  workRoot: string;
  name: string;
  version: string;
  destination: string;
}): Promise<string> {
  const sourceDir = path.join(input.workRoot, `src-${input.name}-${input.version}`);
  await writeJson(path.join(sourceDir, 'package.json'), {
    name: input.name,
    version: input.version,
    type: 'module',
    main: './index.js',
  });
  await writeFile(
    path.join(sourceDir, 'index.js'),
    `export const vendorPackage = '${input.name}@${input.version}';\n`,
  );
  await mkdir(input.destination, { recursive: true });
  await requireProcess(
    ['bun', 'pm', 'pack', '--destination', input.destination, '--quiet'],
    sourceDir,
  );
  return path.join(input.destination, `${input.name}-${input.version}.tgz`);
}

async function writeGateDeclaration(consumerRoot: string): Promise<void> {
  await writeJson(path.join(consumerRoot, '.devkit/gate.json'), {
    schemaVersion: 1,
    commands: ['bun --version'],
    attestationPath: '.devkit/gate-attestation.json',
  });
}

describe('devkit consumer-update npm workspace and formatting regressions', () => {
  test('updates a monorepo whose workspace package depends on relative vendored file:../../ tarballs without ENOENT and keeps confinement intact', async () => {
    const workRoot = await tempRoot('consumer-npm-vendored-tgz-');
    /* Nest two levels deep so an erroneous resolution from consumerRoot climbs into workRoot without colliding. */
    const consumerRoot = path.join(workRoot, 'outer', 'inner', 'consumer');
    const registryRoot = path.join(workRoot, 'registry');
    const stateRoot = path.join(workRoot, 'state');
    const vendorDir = path.join(consumerRoot, 'data/vendor/bundle');
    const viewerDir = path.join(consumerRoot, 'packages/aaa-viewer');
    const frontendDir = path.join(consumerRoot, 'packages/frontend');
    await mkdir(stateRoot, { recursive: true });
    await writeGateDeclaration(consumerRoot);

    await packLocalTarball({
      workRoot,
      name: 'vendor-alpha',
      version: '0.3.13',
      destination: vendorDir,
    });
    await packLocalTarball({
      workRoot,
      name: 'vendor-beta',
      version: '0.1.0',
      destination: vendorDir,
    });

    const registry = await startLocalNpmRegistry(registryRoot, ['0.296.0', '0.297.0']);
    try {
      await writeJson(path.join(consumerRoot, 'package.json'), {
        name: 'example-monorepo',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
      });
      await writeJson(path.join(viewerDir, 'package.json'), {
        name: '@example/aaa-viewer',
        version: '1.0.0',
        private: true,
        peerDependencies: { 'vendor-alpha': '*', 'vendor-beta': '*' },
      });
      await writeJson(path.join(frontendDir, 'package.json'), {
        name: '@example/frontend',
        version: '1.0.0',
        private: true,
        dependencies: {
          '@example/aaa-viewer': 'workspace:*',
          'vendor-alpha': 'file:../../data/vendor/bundle/vendor-alpha-0.3.13.tgz',
          'vendor-beta': 'file:../../data/vendor/bundle/vendor-beta-0.1.0.tgz',
        },
        devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
      });

      /* Initial install uses a throwaway cache so the update runs against a cold cache. */
      await requireProcess(['bun', 'install', '--registry', registry.url], consumerRoot, {
        environmentWith: {
          BUN_INSTALL_CACHE_DIR: path.join(workRoot, 'initial-cache'),
        },
      });

      const commonInput = makeUpdateInput(workRoot, stateRoot, registry, '0.297.0');
      const upgraded = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, version: '0.297.0' },
      });
      expect({ status: upgraded.status, detail: upgraded.detail }).toMatchObject({
        status: 'applied',
      });
      expect(upgraded.exitCode).toBe(0);
      expect(upgraded.npmRelease?.version).toBe('0.297.0');

      const rootManifest = JSON.parse(
        await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
      );
      const frontendManifest = JSON.parse(
        await readFile(path.join(frontendDir, 'package.json'), 'utf8'),
      );
      expect(rootManifest.devDependencies[DEVKIT_PACKAGE_NAME]).toBe('0.297.0');
      expect(frontendManifest.devDependencies[DEVKIT_PACKAGE_NAME]).toBe('0.297.0');

      /* Both vendored tarballs must be installed and resolvable from the declaring workspace. */
      const resolved = await requireProcess(
        [
          'bun',
          '--no-install',
          '-e',
          "console.log(JSON.stringify([await import('vendor-alpha'), await import('vendor-beta')]))",
        ],
        frontendDir,
      );
      expect(resolved).toContain('vendor-alpha@0.3.13');
      expect(resolved).toContain('vendor-beta@0.1.0');

      /* Negative control: a workspace tarball symlink escaping consumerRoot must be refused before warmup. */
      const outsideTgz = await packLocalTarball({
        workRoot,
        name: 'outside-pkg',
        version: '1.0.0',
        destination: path.join(workRoot, 'outside'),
      });
      await symlink(outsideTgz, path.join(vendorDir, 'escaped.tgz'));
      await writeJson(path.join(frontendDir, 'package.json'), {
        name: '@example/frontend',
        version: '1.0.0',
        private: true,
        dependencies: {
          '@example/aaa-viewer': 'workspace:*',
          'vendor-alpha': 'file:../../data/vendor/bundle/vendor-alpha-0.3.13.tgz',
          'vendor-beta': 'file:../../data/vendor/bundle/vendor-beta-0.1.0.tgz',
          'outside-pkg': 'file:../../data/vendor/bundle/escaped.tgz',
        },
        devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
      });
      await writeJson(path.join(consumerRoot, 'package.json'), {
        name: 'example-monorepo',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
      });
      const escaped = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, version: '0.297.0' },
      });
      expect(escaped.status).toBe('failed');
      expect(escaped.detail).toContain('escapes consumer root');
    } finally {
      registry.close();
    }
  });

  test('installs nested standalone boundaries deepest-first before root prepare runs frozen-lockfile install, and rolls back both cleanly on failure', async () => {
    const workRoot = await tempRoot('consumer-npm-deepest-first-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const registryRoot = path.join(workRoot, 'registry');
    const stateRoot = path.join(workRoot, 'state');
    const templateDir = path.join(consumerRoot, 'packages/starter/template');
    const orderLog = path.join(workRoot, 'install-order.log');
    await mkdir(templateDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await writeGateDeclaration(consumerRoot);

    const registry = await startLocalNpmRegistry(registryRoot, ['0.296.0', '0.297.0']);
    try {
      await writeFile(
        path.join(templateDir, 'bunfig.toml'),
        `[install]\nregistry = ${JSON.stringify(registry.url)}\n`,
      );
      const appendOrderScript = (label: string) =>
        `printf '${label}\\n' >> '${orderLog}'`;
      await writeJson(path.join(templateDir, 'package.json'), {
        name: 'example-starter-template',
        private: true,
        scripts: { prepare: appendOrderScript('template') },
        devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
      });
      await writeJson(path.join(consumerRoot, 'package.json'), {
        name: 'example-starter-monorepo',
        private: true,
        workspaces: ['packages/*'],
        scripts: {
          prepare: `${appendOrderScript('root')} && bun install --cwd packages/starter/template --frozen-lockfile`,
        },
        devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
      });

      /* Initial install: nested standalone boundary first, then root so root prepare passes. */
      await requireProcess(['bun', 'install', '--registry', registry.url], templateDir);
      await requireProcess(['bun', 'install', '--registry', registry.url], consumerRoot);
      await rm(orderLog, { force: true });

      const commonInput = makeUpdateInput(workRoot, stateRoot, registry, '0.297.0');
      const upgraded = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, version: '0.297.0' },
      });
      expect({ status: upgraded.status, detail: upgraded.detail }).toMatchObject({
        status: 'applied',
      });
      expect(upgraded.exitCode).toBe(0);
      expect(upgraded.npmRelease?.version).toBe('0.297.0');

      const orderLines = (await readFile(orderLog, 'utf8')).trim().split('\n');
      expect(orderLines[0]).toBe('template');
      expect(orderLines.indexOf('root')).toBeGreaterThan(0);

      const rootManifest = JSON.parse(
        await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
      );
      const templateManifest = JSON.parse(
        await readFile(path.join(templateDir, 'package.json'), 'utf8'),
      );
      expect(rootManifest.devDependencies[DEVKIT_PACKAGE_NAME]).toBe('0.297.0');
      expect(templateManifest.devDependencies[DEVKIT_PACKAGE_NAME]).toBe('0.297.0');

      /* Negative control: a failing root prepare rolls back both template and root manifests and lockfiles cleanly. */
      const brokenRootManifest = `${JSON.stringify(
        {
          name: 'example-starter-monorepo',
          private: true,
          workspaces: ['packages/*'],
          scripts: { prepare: 'exit 19' },
          devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
        },
        null,
        2,
      )}\n`;
      const templatePkgBefore = `${JSON.stringify(
        {
          name: 'example-starter-template',
          private: true,
          devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
        },
        null,
        2,
      )}\n`;
      await writeFile(path.join(consumerRoot, 'package.json'), brokenRootManifest);
      await writeFile(path.join(templateDir, 'package.json'), templatePkgBefore);
      await requireProcess(['bun', 'install', '--registry', registry.url], templateDir);
      const templateLockBefore = await readFile(
        path.join(templateDir, 'bun.lock'),
        'utf8',
      );
      const rootLockBefore = await readFile(path.join(consumerRoot, 'bun.lock'), 'utf8');

      const rolledBack = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, version: '0.297.0' },
      });
      expect(rolledBack.status).toBe('failed');
      expect(rolledBack.detail).not.toContain('consumer-update-npm-rollback-failed');
      expect(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')).toBe(
        brokenRootManifest,
      );
      expect(await readFile(path.join(templateDir, 'package.json'), 'utf8')).toBe(
        templatePkgBefore,
      );
      expect(await readFile(path.join(templateDir, 'bun.lock'), 'utf8')).toBe(
        templateLockBefore,
      );
      expect(await readFile(path.join(consumerRoot, 'bun.lock'), 'utf8')).toBe(
        rootLockBefore,
      );
    } finally {
      registry.close();
    }
  });

  test('preserves package.json formatting and compact single-line arrays on update and first-install', async () => {
    const workRoot = await tempRoot('consumer-npm-format-preserve-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const firstInstallRoot = path.join(workRoot, 'first-install');
    const registryRoot = path.join(workRoot, 'registry');
    const stateRoot = path.join(workRoot, 'state');
    await mkdir(stateRoot, { recursive: true });
    await writeGateDeclaration(consumerRoot);
    await writeGateDeclaration(firstInstallRoot);

    const compactManifest = `{
  "name": "example-formatted-consumer",
  "private": true,
  "keywords": ["alpha", "beta"],
  "workspaces": ["packages/*"],
  "release": {
    "audience": ["operators", "developers"]
  },
  "devDependencies": {
    "stitchdevkit": "0.296.0"
  }
}
`;
    const firstInstallManifest = `{
  "name": "example-first-install-consumer",
  "private": true,
  "keywords": ["alpha", "beta"],
  "release": {
    "audience": ["operators", "developers"]
  }
}
`;
    await writeFile(path.join(consumerRoot, 'package.json'), compactManifest);
    await writeFile(path.join(firstInstallRoot, 'package.json'), firstInstallManifest);

    const registry = await startLocalNpmRegistry(registryRoot, ['0.296.0', '0.297.0']);
    try {
      const commonInput = makeUpdateInput(workRoot, stateRoot, registry, '0.297.0');
      const upgraded = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, version: '0.297.0' },
      });
      expect({ status: upgraded.status, detail: upgraded.detail }).toMatchObject({
        status: 'applied',
      });
      const afterUpdate = await readFile(path.join(consumerRoot, 'package.json'), 'utf8');
      expect(afterUpdate).toBe(compactManifest.replace('"0.296.0"', '"0.297.0"'));
      expect(afterUpdate).toContain('"keywords": ["alpha", "beta"]');
      expect(afterUpdate).toContain('"workspaces": ["packages/*"]');
      expect(afterUpdate).toContain('"audience": ["operators", "developers"]');

      const adopted = await runConsumerUpdate({
        ...commonInput,
        request: { root: firstInstallRoot, version: '0.297.0' },
      });
      expect({ status: adopted.status, detail: adopted.detail }).toMatchObject({
        status: 'applied',
      });
      const afterFirstInstall = await readFile(
        path.join(firstInstallRoot, 'package.json'),
        'utf8',
      );
      expect(afterFirstInstall).toContain('"keywords": ["alpha", "beta"]');
      expect(afterFirstInstall).toContain('"audience": ["operators", "developers"]');
      expect(afterFirstInstall).toContain('"stitchdevkit": "0.297.0"');
    } finally {
      registry.close();
    }
  });
});
