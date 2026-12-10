import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/index.ts';
import { presentConsumerUpdate } from '../src/consumer-update/cli.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import type { HostAppsProfile } from '../src/host-apps/profile.ts';
import { startLocalNpmRegistry } from './fixtures/npm-release-registry.ts';

const tempRoot = temporaryRoots();

function makeGithubHostProfile(stateRoot: string): HostAppsProfile {
  return {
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
}

const LEGACY_CONFIG = `import { defineManagedApplicationRelease } from 'stitchdevkit/release';

export const managedApplicationRelease = defineManagedApplicationRelease({
  application: {
    id: 'demo-app',
    scripts: {
      check: 'check',
      lint: 'lint',
      test: 'test',
    },
  },
});
`;

const BOILERPLATE_RUNNER = `import path from 'node:path';
import { runReleaseProjectCommand } from 'stitchdevkit/release';
import { managedApplicationRelease } from './project-config.ts';

await runReleaseProjectCommand({
  declaration: { managedApplicationRelease },
  projectRoot: path.resolve(import.meta.dir, '../..'),
  args: Bun.argv.slice(2),
});
`;

const CUSTOM_RUNNER = `import path from 'node:path';
import { runReleaseProjectCommand } from 'stitchdevkit/release';
import { managedApplicationRelease } from './project-config.ts';

const extraBanner = 'custom-hook';
console.error(extraBanner);
await runReleaseProjectCommand({
  declaration: { managedApplicationRelease },
  projectRoot: path.resolve(import.meta.dir, '../..'),
  args: Bun.argv.slice(2),
});
`;

describe('devkit consumer-update npm path automatic mechanical migrations', () => {
  test('previews on --check without mutating, applies all migrations on update, and is idempotent on repeat run', async () => {
    const workRoot = await tempRoot('consumer-npm-mech-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const registryRoot = path.join(workRoot, 'registry');
    const stateRoot = path.join(workRoot, 'state');
    await mkdir(path.join(consumerRoot, '.devkit/plugins'), { recursive: true });
    await mkdir(path.join(consumerRoot, 'scripts/release'), { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    const registry = await startLocalNpmRegistry(registryRoot, ['0.300.0', '0.301.0']);
    try {
      await writeFile(
        path.join(consumerRoot, '.devkit/gate.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            commands: ['bun --version'],
            attestationPath: '.devkit/gate-attestation.json',
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, 'package.json'),
        `${JSON.stringify(
          {
            name: 'example-npm-consumer',
            private: true,
            scripts: {
              'release:explain': 'bun scripts/release/runner.ts explain --json',
              'release:deploy': 'bun scripts/release/runner.ts deploy',
            },
            devDependencies: {
              [DEVKIT_PACKAGE_NAME]: '0.300.0',
            },
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, 'scripts/release/project-config.ts'),
        LEGACY_CONFIG,
      );
      await writeFile(
        path.join(consumerRoot, 'scripts/release/runner.ts'),
        BOILERPLATE_RUNNER,
      );
      await writeFile(
        path.join(consumerRoot, '.passport.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            identity: { repositoryId: 'fixture/npm-consumer' },
            rules: {
              fieldOrder: ['title', 'status'],
              biomeProfile: 'strict',
              boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
            },
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, 'biome.json'),
        `${JSON.stringify(
          {
            extends: [
              './node_modules/stitchdevkit/quality/configs/biome.json',
              './.devkit/plugins/restricted-imports.json',
            ],
            plugins: ['./.devkit/plugins/no-raw-ui-primitives.grit'],
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, '.devkit/plugins/no-raw-ui-primitives.grit'),
        '// stale template\n',
      );
      await writeFile(
        path.join(consumerRoot, '.devkit/plugins/restricted-imports.json'),
        '{}\n',
      );

      const missingOrigin = async (): Promise<{
        status: 'missing';
        profilePath: string;
      }> => ({
        status: 'missing',
        profilePath: path.join(workRoot, 'missing-origin-profile.json'),
      });
      const commonInput = {
        readOriginProfile: missingOrigin,
        readProfile: async () => makeGithubHostProfile(stateRoot),
        readGithubHead: registry.githubHead('0.301.0'),
        npmRegistry: registry.url,
      };

      // Dry-run (--check): previews all 4 migrations without touching disk.
      const preview = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, check: true },
      });
      expect(preview.status).toBe('dry-run');
      expect(preview.appliedMigrations?.map((m) => [m.id, m.status])).toEqual([
        ['align-passport', 'planned'],
        ['migrate-lint-to-universal-gates', 'planned'],
        ['retire-boilerplate-release-runner', 'planned'],
        ['rerender-quality-plugins', 'planned'],
      ]);
      expect(presentConsumerUpdate(preview)).toContain('Mechanical migrations (4):');
      expect(
        await Bun.file(path.join(consumerRoot, 'scripts/release/runner.ts')).exists(),
      ).toBe(true);

      // Apply update: upgrades npm package AND runs all 4 mechanical migrations.
      const applied = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot },
      });
      expect(applied.status).toBe('applied');
      expect(applied.exitCode).toBe(0);
      expect(applied.appliedMigrations?.map((m) => [m.id, m.status])).toEqual([
        ['align-passport', 'applied'],
        ['migrate-lint-to-universal-gates', 'applied'],
        ['retire-boilerplate-release-runner', 'applied'],
        ['rerender-quality-plugins', 'applied'],
      ]);
      expect(
        await Bun.file(path.join(consumerRoot, 'scripts/release/runner.ts')).exists(),
      ).toBe(false);
      const pkgAfter = JSON.parse(
        await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
      );
      expect(pkgAfter.scripts['release:explain']).toBe('devkit-release explain --json');
      expect(pkgAfter.scripts['release:deploy']).toBe('devkit-release deploy');
      const configAfter = await readFile(
        path.join(consumerRoot, 'scripts/release/project-config.ts'),
        'utf8',
      );
      expect(configAfter).toContain('{ id: \'lint\', script: "lint" }');
      expect(configAfter).not.toMatch(/\blint:\s*['"]/);

      // Repeat apply on already-migrated repo: 0 migrations applied (idempotent).
      const repeated = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot },
      });
      expect(repeated.status).toBe('applied');
      expect(repeated.appliedMigrations).toEqual([]);
      expect(presentConsumerUpdate(repeated)).not.toContain('Mechanical migrations');
    } finally {
      registry.close();
    }
  });

  test('negative control: custom scripts/release/runner.ts is preserved with a warning during npm consumer-update', async () => {
    const workRoot = await tempRoot('consumer-npm-custom-runner-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const registryRoot = path.join(workRoot, 'registry');
    const stateRoot = path.join(workRoot, 'state');
    await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });
    await mkdir(path.join(consumerRoot, 'scripts/release'), { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    const registry = await startLocalNpmRegistry(registryRoot, ['0.300.0', '0.301.0']);
    try {
      await writeFile(
        path.join(consumerRoot, '.devkit/gate.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            commands: ['bun --version'],
            attestationPath: '.devkit/gate-attestation.json',
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, 'package.json'),
        `${JSON.stringify(
          {
            name: 'example-custom-runner',
            private: true,
            scripts: {
              'release:deploy': 'bun scripts/release/runner.ts deploy',
            },
            devDependencies: {
              [DEVKIT_PACKAGE_NAME]: '0.300.0',
            },
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, 'scripts/release/project-config.ts'),
        `import { defineManagedApplicationRelease } from 'stitchdevkit/release';
export const project = defineManagedApplicationRelease({
  project: 'demo-app',
  product: 'demo-app',
  environment: 'production',
  application: { unit: 'demo-app', scripts: { check: 'check', test: 'test' } },
});
`,
      );
      await writeFile(
        path.join(consumerRoot, 'scripts/release/runner.ts'),
        CUSTOM_RUNNER,
      );

      const missingOrigin = async (): Promise<{
        status: 'missing';
        profilePath: string;
      }> => ({
        status: 'missing',
        profilePath: path.join(workRoot, 'missing-origin-profile.json'),
      });
      const applied = await runConsumerUpdate({
        readOriginProfile: missingOrigin,
        readProfile: async () => makeGithubHostProfile(stateRoot),
        readGithubHead: registry.githubHead('0.301.0'),
        npmRegistry: registry.url,
        request: { root: consumerRoot },
      });
      expect(applied.status).toBe('applied');
      expect(applied.appliedMigrations).toEqual([
        expect.objectContaining({
          id: 'retire-boilerplate-release-runner',
          status: 'warning',
          files: ['scripts/release/runner.ts'],
        }),
      ]);
      // Custom runner and its package.json script must stay untouched.
      expect(
        await readFile(path.join(consumerRoot, 'scripts/release/runner.ts'), 'utf8'),
      ).toBe(CUSTOM_RUNNER);
      const pkgAfter = JSON.parse(
        await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
      );
      expect(pkgAfter.scripts['release:deploy']).toBe(
        'bun scripts/release/runner.ts deploy',
      );
    } finally {
      registry.close();
    }
  });
});
