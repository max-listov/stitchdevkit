import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import {
  PASSPORT_FILE,
  PassportCatalogSchema,
  PassportSchema,
} from '../src/passport-schema.ts';
import { inspectWorkspaceVersions } from '../src/workspace-versions.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const BIOME = path.resolve(devkitPackageRoot, '../..', 'node_modules/.bin/biome');

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-workspace-versions-');
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  return root;
}

async function cli(argv: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(argv, {
    cwd,
    packageRoot: PACKAGE_ROOT,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('workspace package version enforcement', () => {
  test('a clean monorepo with version only at the root passes with zero findings', async () => {
    const root = await workspace({
      'package.json': JSON.stringify({
        name: 'example-app',
        version: '2026.11.25.1',
        private: true,
        workspaces: ['packages/*'],
      }),
      'packages/backend/package.json': JSON.stringify({
        name: '@example/backend',
        private: true,
      }),
      'packages/frontend/package.json': JSON.stringify({
        name: '@example/frontend',
        private: true,
      }),
    });
    const report = await inspectWorkspaceVersions({ root });
    expect(report.status).toBe('checked');
    expect(report.findings).toEqual([]);
    expect(report.packages).toHaveLength(2);
    const result = await cli(['workspace-versions'], root);
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).toContain('2 workspace package(s) clean');
  });

  test('a private workspace subpackage carrying 0.1.0 outside the allowlist fails with its exact path', async () => {
    const root = await workspace({
      'package.json': JSON.stringify({
        name: 'example-app',
        version: '2026.11.25.1',
        private: true,
        workspaces: ['packages/*'],
      }),
      'packages/backend/package.json': JSON.stringify({
        name: '@example/backend',
        private: true,
      }),
      'packages/frontend/package.json': JSON.stringify({
        name: '@example/frontend',
        version: '0.1.0',
        private: true,
      }),
    });
    const result = await cli(['workspace-versions'], root);
    expect(result.code).toBe(1);
    expect(result.err).toContain('packages/frontend/package.json');
    expect(result.err).toContain('"0.1.0"');
    expect(result.err).toContain('1 violation(s)');
  });

  test('independent release lines declared in rules.workspaceVersions.allow pass, and stale allow entries fail', async () => {
    const passport = {
      schemaVersion: 1,
      identity: { repositoryId: 'owner/example-app' },
      rules: {
        workspaceVersions: {
          allow: [
            { path: 'packages/cli', reason: 'Independent published CLI release line' },
            { path: 'packages/fleet', reason: 'Independent published fleet package' },
          ],
        },
      },
    };
    expect(PassportSchema.safeParse(passport).success).toBe(true);
    expect(PassportCatalogSchema.safeParse(passport).success).toBe(true);

    const root = await workspace({
      [PASSPORT_FILE]: JSON.stringify(passport),
      'package.json': JSON.stringify({
        name: 'example-app',
        version: '2026.11.25.1',
        private: true,
        workspaces: ['packages/*'],
      }),
      'packages/backend/package.json': JSON.stringify({
        name: '@example/backend',
        private: true,
      }),
      'packages/cli/package.json': JSON.stringify({
        name: '@example/cli',
        version: '3.0.0',
        private: true,
      }),
      'packages/fleet/package.json': JSON.stringify({
        name: '@example/fleet',
        version: '1.2.0',
        private: true,
      }),
    });
    const clean = await cli(['workspace-versions'], root);
    expect(clean.code).toBe(0);
    expect(clean.err).toBe('');
    expect(clean.out).toContain('3 workspace package(s) clean, 2 allowlisted');

    /* Removing version from an allowlisted package makes the passport entry stale and fails closed. */
    await writeFile(
      path.join(root, 'packages/fleet/package.json'),
      JSON.stringify({ name: '@example/fleet', private: true }),
    );
    const stale = await cli(['workspace-versions'], root);
    expect(stale.code).toBe(1);
    expect(stale.err).toContain('.passport.json');
    expect(stale.err).toContain('packages/fleet');
  });

  test('duplicate allowlist paths are refused by PassportSchema', () => {
    const parsed = PassportSchema.safeParse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/example-app' },
      rules: {
        workspaceVersions: {
          allow: [
            { path: 'packages/cli', reason: 'First' },
            { path: 'packages/cli', reason: 'Duplicate' },
          ],
        },
      },
    });
    expect(parsed.success).toBe(false);
  });

  test('the product and a package published on its own pass; an internal version is refused however the package looks', async () => {
    const root = await workspace({
      'package.json': JSON.stringify({
        name: 'example-suite',
        version: '1.4.0',
        private: true,
        workspaces: { packages: ['packages/*', '!packages/fixture'] },
      }),
      'packages/product/package.json': JSON.stringify({
        name: 'example-product',
        version: '1.4.0',
        exports: { '.': './src/index.ts' },
      }),
      'packages/core/package.json': JSON.stringify({
        name: 'example-core',
        version: '0.12.0',
        publishConfig: { access: 'public' },
      }),
      'packages/internal/package.json': JSON.stringify({
        name: '@example/internal',
        version: '0.0.1',
      }),
      'packages/library/package.json': JSON.stringify({
        name: '@example/library',
        version: '0.3.0',
        exports: { '.': './src/index.ts' },
      }),
      'packages/build/package.json': JSON.stringify({
        name: '@example/build',
        version: '0.0.2',
        private: true,
      }),
      'packages/fixture/package.json': JSON.stringify({
        name: '@example/fixture',
        version: '0.0.1',
        private: true,
      }),
    });
    const result = await cli(['workspace-versions'], root);
    expect(result.code).toBe(1);
    for (const refused of ['internal', 'library', 'build'])
      expect(result.err).toContain(`✗ packages/${refused}/package.json`);
    for (const accepted of ['product', 'core', 'fixture'])
      expect(`${result.out}\n${result.err}`).not.toContain(
        `packages/${accepted}/package.json`,
      );
  });

  test('devkit-quality check enforces workspace versions automatically on monorepos', async () => {
    const root = await workspace({
      'package.json': JSON.stringify({
        name: 'example-app',
        version: '2026.11.25.1',
        private: true,
        workspaces: ['packages/*'],
      }),
      'packages/app/package.json': JSON.stringify({
        name: '@example/app',
        version: '0.1.0',
        private: true,
      }),
      'packages/app/src/index.ts': 'console.log(1);\n',
      'biome.json': JSON.stringify({
        root: true,
        formatter: { enabled: false },
        files: { includes: ['packages/**'] },
      }),
      [PASSPORT_FILE]: JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/example-app' },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['packages/app/src'] } },
      }),
    });
    await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
    await symlink(BIOME, path.join(root, 'node_modules/.bin/biome'));
    await typecheckedBy(root, ['packages/app/src/**/*.ts']);
    requireProcessSync(['git', 'init', '-q', '-b', 'main'], root);

    const blocked = await cli(['check'], root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('→ workspace versions');
    expect(blocked.err).toContain('packages/app/package.json');
    expect(blocked.err).toContain('❌ quality: workspace versions failed');

    await writeFile(
      path.join(root, 'packages/app/package.json'),
      JSON.stringify({ name: '@example/app', private: true }),
    );
    const passed = await cli(['check'], root);
    expect(passed.code).toBe(0);
    expect(passed.err).toBe('');
    expect(passed.out).toContain('→ workspace versions');
    expect(passed.out).toContain('✅ quality:');
  });
});
