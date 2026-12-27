import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { loadSelf } from '../../src/accountability/inspect.ts';
import { requireExitZero, runFiniteCommand } from '../../src/command.ts';
import { assertConsumerSdkDependencies } from '../../src/consumer-sdk-dependencies.ts';
import { findUndeclaredSdkImports } from '../../src/consumer-update/application-imports.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { releaseAfterMinimum } from '../../test/fixtures/suite-fixture.ts';
import {
  commitAndRemoveNpmUpdateBackup,
  createNpmUpdateBackup,
} from '../src/consumer-update/npm-update-backup.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import type { HostAppsProfile } from '../src/host-apps/profile.ts';
import { startLocalNpmRegistry } from './fixtures/npm-release-registry.ts';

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

describe('devkit consumer-update npm backup isolation in Git repositories', () => {
  test('never scans moved node_modules backup as application code when judged: true, while refusing genuine undeclared imports', async () => {
    const workRoot = await tempRoot('consumer-npm-git-imports-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const registryRoot = path.join(workRoot, 'registry');
    const stateRoot = path.join(workRoot, 'state');
    const legacyArchiveRel = `.devkit/archives/stitchdevkit-${releaseAfterMinimum(0, 1)}.tgz`;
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
        release: { version: releaseAfterMinimum(0, 1) },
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
      targetVersion: releaseAfterMinimum(1),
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

    const registry = await startLocalNpmRegistry(
      registryRoot,
      [releaseAfterMinimum(1), releaseAfterMinimum(2)],
      {
        plainPackages: [SDK_DEP_NAME, APP_DEP_NAME],
        devkitDependencies: { [SDK_DEP_NAME]: '1.0.0' },
      },
    );
    const profile: HostAppsProfile = {
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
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
      readGithubHead: registry.githubHead(releaseAfterMinimum(2)),
      npmRegistry: registry.url,
    };

    try {
      /* Positive control: origin-suite -> npm migration succeeds in a Git repo with judged: true. */
      const migrated = await runConsumerUpdate({
        ...common,
        request: { root: consumerRoot, version: releaseAfterMinimum(1) },
      });
      expect({ status: migrated.status, detail: migrated.detail }).toMatchObject({
        status: 'applied',
      });
      expect(migrated.npmRelease?.version).toBe(releaseAfterMinimum(1));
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
        request: { root: consumerRoot, version: releaseAfterMinimum(2) },
      });
      expect(refused.status).toBe('failed');
      expect(refused.detail).toContain('devkit-application-undeclared-import');
      expect(refused.detail).toContain('src/undeclared.ts');
      const rolledBackPkg = JSON.parse(
        await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
      );
      expect(rolledBackPkg.devDependencies[DEVKIT_PACKAGE_NAME]).toBe(
        releaseAfterMinimum(1),
      );

      /* Positive control: removing the undeclared import allows the npm -> npm update to succeed. */
      await rm(path.join(consumerRoot, 'src/undeclared.ts'), { force: true });
      const upgraded = await runConsumerUpdate({
        ...common,
        request: { root: consumerRoot, version: releaseAfterMinimum(2) },
      });
      expect(upgraded.status).toBe('applied');
      expect(upgraded.npmRelease?.version).toBe(releaseAfterMinimum(2));
    } finally {
      registry.close();
    }
  });
});
