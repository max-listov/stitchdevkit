import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { classifyReleaseEngineLayout } from '../src/consumer-layout.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { declarationMigrationDoctorCheck } from '../src/doctor-declaration-migration.ts';
import { accountabilityConsumer } from './fixtures/accountability-consumer.ts';

const tempRoot = temporaryRoots();

describe('devkit-doctor canonical devkit.config.ts layout and legacy declaration migration', () => {
  test('returns null on a clean root devkit.config.ts repository with no legacy release files', async () => {
    const root = await tempRoot('doctor-clean-decl-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'shop',
        private: true,
        scripts: {
          check: 'true',
          test: 'true',
          'release:check': 'devkit check',
          deploy: 'devkit deploy',
        },
      }),
    );
    await writeFile(
      path.join(root, 'devkit.config.ts'),
      "import { bunApi, defineApp } from 'stitchdevkit/app';\nexport default defineApp({ id: 'shop', roles: { api: bunApi() } });\n",
    );

    expect(await declarationMigrationDoctorCheck(root)).toBeNull();
    expect(
      await classifyReleaseEngineLayout({
        consumerRoot: root,
        rootScripts: { 'release:check': 'devkit check' },
      }),
    ).toEqual({
      state: 'adopted',
      releaseCheck: 'declaration',
      hasReleasePrepare: false,
      hasCanonicalRunner: false,
      hasDeclaration: true,
      hasReleasePackage: false,
      missingPrerequisites: [],
    });
  });

  test('diagnoses legacy scripts/release(s) layouts and emits a concrete devkit.config.ts migration patch', async () => {
    const root = await tempRoot('doctor-legacy-decl-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(root, 'scripts/releases'), { recursive: true });
    await mkdir(path.join(root, 'apps/api'), { recursive: true });
    await mkdir(path.join(root, 'apps/web'), { recursive: true });
    await mkdir(path.join(root, 'packages/db/prisma'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: '@example/storefront',
        private: true,
        workspaces: ['apps/*', 'packages/*'],
        scripts: {
          check: 'tsc --noEmit',
          test: 'bun test',
          lint: 'biome check .',
          'release:prepare': 'cd scripts/release && bun install --frozen-lockfile',
          'release:check':
            'bun run release:prepare && bun scripts/release/runner.ts check',
        },
      }),
    );
    await writeFile(
      path.join(root, 'apps/api/package.json'),
      JSON.stringify({ name: '@storefront/api', dependencies: { zod: '^4' } }),
    );
    await writeFile(
      path.join(root, 'apps/web/package.json'),
      JSON.stringify({ name: '@storefront/web', dependencies: { next: '^15' } }),
    );
    await writeFile(
      path.join(root, 'packages/db/prisma/schema.prisma'),
      'datasource db {}\n',
    );
    await writeFile(path.join(root, 'scripts/release/project-config.ts'), 'export {};\n');
    await writeFile(path.join(root, 'scripts/release/package.json'), '{"name":"rel"}\n');
    await writeFile(path.join(root, 'scripts/release/runner.ts'), '// legacy runner\n');
    await writeFile(path.join(root, 'scripts/releases/declaration.ts'), 'export {};\n');

    const check = await declarationMigrationDoctorCheck(root);
    expect(check).not.toBeNull();
    expect(check).toMatchObject({
      id: 'declaration-layout-migration',
      status: 'warning',
      blocking: false,
    });
    expect(check?.detail).toContain('scripts/release/project-config.ts');
    expect(check?.detail).toContain('scripts/release/package.json');
    expect(check?.detail).toContain('scripts/release/runner.ts');
    expect(check?.detail).toContain('scripts/releases/declaration.ts');
    expect(check?.detail).toContain("from 'stitchdevkit/app'");
    expect(check?.detail).toContain("id: 'storefront'");
    expect(check?.detail).toContain("api: bunApi({ dir: 'apps/api' })");
    expect(check?.detail).toContain("web: nextApp({ dir: 'apps/web' })");
    expect(check?.detail).toContain("migrate: prisma({ dir: 'packages/db' })");
    expect(check?.detail).toContain("gates: { lifecycle: 'lint' }");
    expect(check?.detail).toContain('"release:check": "devkit check"');
    expect(check?.detail).toContain('devkit bind production --node');
  });

  test('doctorConsumer validates root devkit.config.ts layout and flags leftover scripts/release/package.json', async () => {
    const consumer = await accountabilityConsumer();
    const manifestPath = path.join(consumer.root, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await writeFile(
      manifestPath,
      `${JSON.stringify({
        ...manifest,
        scripts: {
          ...manifest.scripts,
          'quality:check': 'devkit quality check',
          gate: 'bun run check',
          'release:check': 'devkit check',
          deploy: 'devkit deploy',
        },
      })}\n`,
    );
    await writeFile(
      path.join(consumer.root, 'devkit.config.ts'),
      "import { bunApi, defineApp } from 'stitchdevkit/app';\nexport default defineApp({ id: 'shop', roles: { api: bunApi() } });\n",
    );

    const cleanReport = await doctorConsumer({
      root: consumer.root,
      publicKeyPem: consumer.publicKeyPem,
    });
    expect(cleanReport.checks.find((check) => check.id === 'layout')).toMatchObject({
      status: 'passed',
      blocking: false,
    });
    expect(
      cleanReport.checks.find((check) => check.id === 'declaration-layout-migration'),
    ).toBeUndefined();

    /* Leftover legacy release package beside root devkit.config.ts triggers both layout refusal and migration advice. */
    await mkdir(path.join(consumer.root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(consumer.root, 'scripts/release/package.json'),
      '{"name":"legacy-release"}\n',
    );
    const dirtyReport = await doctorConsumer({
      root: consumer.root,
      publicKeyPem: consumer.publicKeyPem,
    });
    expect(
      dirtyReport.checks.find((check) => check.id === 'layout-release-engine-partial'),
    ).toMatchObject({ status: 'failed', blocking: true });
    expect(
      dirtyReport.checks.find((check) => check.id === 'declaration-layout-migration'),
    ).toMatchObject({ status: 'warning', blocking: false });
    await rm(path.join(consumer.root, 'scripts/release'), {
      recursive: true,
      force: true,
    });
  }, 300_000);
});
