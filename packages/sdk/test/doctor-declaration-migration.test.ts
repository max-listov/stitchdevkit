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

  test('skips library release declarations (stitchdevkit/release/library) while still flagging comment-only mentions', async () => {
    const libraryRoot = await tempRoot('doctor-library-decl-');
    await mkdir(path.join(libraryRoot, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(libraryRoot, 'package.json'),
      JSON.stringify({ name: 'sample-lib', private: true }),
    );
    await writeFile(
      path.join(libraryRoot, 'scripts/release/declaration.ts'),
      [
        "import { defineLibraryRelease } from 'stitchdevkit/release/library';",
        'export const release = defineLibraryRelease({} as never);',
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(libraryRoot, 'scripts/release/package.json'),
      JSON.stringify({ name: 'sample-lib-release', private: true }),
    );
    expect(await declarationMigrationDoctorCheck(libraryRoot)).toBeNull();

    /* Negative control: a comment mentioning stitchdevkit/release/library does not suppress the warning. */
    const legacyAppRoot = await tempRoot('doctor-comment-only-lib-');
    await mkdir(path.join(legacyAppRoot, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(legacyAppRoot, 'package.json'),
      JSON.stringify({ name: 'sample-app', private: true }),
    );
    await writeFile(
      path.join(legacyAppRoot, 'scripts/release/declaration.ts'),
      "// not using 'stitchdevkit/release/library'\nexport const project = {};\n",
    );
    expect(await declarationMigrationDoctorCheck(legacyAppRoot)).toMatchObject({
      id: 'declaration-layout-migration',
      status: 'warning',
      blocking: false,
    });
  });

  test('skips static-site release declarations (defineStaticSiteRelease / staticSiteRelease) while still flagging comment-only mentions', async () => {
    const staticSiteCases: readonly (readonly [string, string])[] = [
      [
        'scripts/release/declaration.ts',
        [
          "import { defineStaticSiteRelease } from 'stitchdevkit/release';",
          'export const staticSiteRelease = defineStaticSiteRelease({} as never);',
          '',
        ].join('\n'),
      ],
      [
        'scripts/release/project-config.ts',
        [
          "import {\n  defineStaticSiteRelease,\n} from 'stitchdevkit/release';",
          'export const staticSiteRelease = defineStaticSiteRelease({} as never);',
          '',
        ].join('\n'),
      ],
      [
        'scripts/release/declaration.ts',
        "export { staticSiteRelease } from './site.ts';\n",
      ],
    ];
    for (const [relativeFile, source] of staticSiteCases) {
      const siteRoot = await tempRoot('doctor-static-site-decl-');
      await mkdir(path.join(siteRoot, 'scripts/release'), { recursive: true });
      await writeFile(
        path.join(siteRoot, 'package.json'),
        JSON.stringify({ name: 'sample-site', private: true }),
      );
      await writeFile(path.join(siteRoot, relativeFile), source);
      expect(await declarationMigrationDoctorCheck(siteRoot)).toBeNull();
    }

    /* Negative controls: comments or plain strings naming defineStaticSiteRelease do not suppress app migration advice. */
    for (const source of [
      '// not using defineStaticSiteRelease\n// export const staticSiteRelease = {};\nexport const project = {};\n',
      "const note = 'defineStaticSiteRelease';\nexport const project = { note };\n",
    ]) {
      const legacyAppRoot = await tempRoot('doctor-comment-only-site-');
      await mkdir(path.join(legacyAppRoot, 'scripts/release'), { recursive: true });
      await writeFile(
        path.join(legacyAppRoot, 'package.json'),
        JSON.stringify({ name: 'sample-app', private: true }),
      );
      await writeFile(path.join(legacyAppRoot, 'scripts/release/declaration.ts'), source);
      const check = await declarationMigrationDoctorCheck(legacyAppRoot);
      expect(check).toMatchObject({
        id: 'declaration-layout-migration',
        status: 'warning',
        blocking: false,
      });
      expect(check?.detail).toContain('bunApi()');
    }
  });

  test('doctorConsumer on a defineStaticSiteRelease repository with devkit:verify neither suggests bunApi() nor reports missing gate', async () => {
    const consumer = await accountabilityConsumer();
    const manifestPath = path.join(consumer.root, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await writeFile(
      manifestPath,
      `${JSON.stringify({
        ...manifest,
        scripts: {
          ...manifest.scripts,
          check: 'true',
          'quality:check': 'devkit quality check',
          'devkit:verify': 'devkit verify --gate .',
          'release:check': 'devkit check',
          deploy: 'devkit deploy',
        },
      })}\n`,
    );
    await mkdir(path.join(consumer.root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(consumer.root, 'scripts/release/declaration.ts'),
      [
        "import { defineStaticSiteRelease } from 'stitchdevkit/release';",
        'export const staticSiteRelease = defineStaticSiteRelease({} as never);',
        '',
      ].join('\n'),
    );

    const report = await doctorConsumer({
      root: consumer.root,
      publicKeyPem: consumer.publicKeyPem,
    });
    expect(
      report.checks.find((check) => check.id === 'declaration-layout-migration'),
    ).toBeUndefined();
    expect(
      report.checks.find((check) => check.id === 'layout-canonical-scripts'),
    ).toBeUndefined();
    expect(report.checks.find((check) => check.id === 'layout')).toMatchObject({
      status: 'passed',
    });
  }, 300_000);

  test('detects packages/* runnable roles, grammy Telegram bots, and prefers scripts.lifecycle over scripts.lint', async () => {
    const root = await tempRoot('doctor-packages-grammy-lifecycle-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(root, 'packages/bot'), { recursive: true });
    await mkdir(path.join(root, 'packages/db/prisma'), { recursive: true });
    await mkdir(path.join(root, 'packages/shared'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: '@example/bot-suite',
        private: true,
        workspaces: ['packages/*'],
        scripts: {
          check: 'tsc --noEmit',
          test: 'bun test',
          lint: 'biome check .',
          lifecycle: 'bun run lint && bun run check',
        },
      }),
    );
    await writeFile(
      path.join(root, 'packages/bot/package.json'),
      JSON.stringify({
        name: '@example/bot',
        dependencies: { grammy: '^1.35.0' },
        scripts: { build: 'bun build src/index.ts --outdir dist' },
      }),
    );
    await writeFile(
      path.join(root, 'packages/db/package.json'),
      JSON.stringify({
        name: '@example/db',
        dependencies: { '@prisma/client': '^6.0.0' },
        scripts: { 'db:generate': 'prisma generate' },
      }),
    );
    await writeFile(
      path.join(root, 'packages/db/prisma/schema.prisma'),
      'datasource db {}\n',
    );
    await writeFile(
      path.join(root, 'packages/shared/package.json'),
      JSON.stringify({
        name: '@example/shared',
        exports: { '.': './src/index.ts' },
      }),
    );
    await writeFile(path.join(root, 'scripts/release/project-config.ts'), 'export {};\n');

    const check = await declarationMigrationDoctorCheck(root);
    expect(check).not.toBeNull();
    expect(check?.detail).toContain('telegramBot');
    expect(check?.detail).toContain(
      "bot: telegramBot({ dir: 'packages/bot', apiRoot: 'https://api.telegram.org' })",
    );
    expect(check?.detail).toContain("gates: { lifecycle: 'lifecycle' }");
    /* Negative control: non-runnable shared/db library packages are not suggested as app roles. */
    expect(check?.detail).not.toContain('db: bunApi');
    expect(check?.detail).not.toContain('shared: bunApi');
  });

  test('quotes non-identifier role keys while keeping valid identifier keys unquoted and emitting parseable TypeScript', async () => {
    const root = await tempRoot('doctor-quoted-role-keys-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(root, 'apps/api'), { recursive: true });
    await mkdir(path.join(root, 'apps/tg-proxy'), { recursive: true });
    await mkdir(path.join(root, 'apps/2fa-worker'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: '@example/gateway',
        private: true,
        workspaces: ['apps/*'],
        scripts: { check: 'tsc --noEmit', test: 'bun test' },
      }),
    );
    await writeFile(
      path.join(root, 'apps/api/package.json'),
      JSON.stringify({ name: '@example/api' }),
    );
    await writeFile(
      path.join(root, 'apps/tg-proxy/package.json'),
      JSON.stringify({ name: '@example/tg-proxy' }),
    );
    await writeFile(
      path.join(root, 'apps/2fa-worker/package.json'),
      JSON.stringify({ name: '@example/2fa-worker' }),
    );
    await writeFile(path.join(root, 'scripts/release/project-config.ts'), 'export {};\n');

    const check = await declarationMigrationDoctorCheck(root);
    expect(check).not.toBeNull();
    const detail = check?.detail ?? '';
    expect(detail).toContain("    'tg-proxy': bunApi({ dir: 'apps/tg-proxy' }),");
    expect(detail).toContain("    '2fa-worker': bunWorker({ dir: 'apps/2fa-worker' }),");
    /* Negative control: valid identifier keys stay unquoted. */
    expect(detail).toContain("    api: bunApi({ dir: 'apps/api' }),");
    expect(detail).not.toContain("'api':");

    const snippetStart = detail.indexOf('import {');
    const snippetEnd = detail.indexOf('});', snippetStart);
    expect(snippetStart).toBeGreaterThan(-1);
    expect(snippetEnd).toBeGreaterThan(snippetStart);
    const snippet = detail.slice(snippetStart, snippetEnd + 3);
    const transpiled = new Bun.Transpiler({ loader: 'ts' }).transformSync(snippet);
    expect(transpiled).toContain('defineApp');
  });

  test('does not suggest non-buildable packages/* tools with start-only scripts as bunApi roles', async () => {
    const root = await tempRoot('doctor-packages-start-build-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(root, 'packages/api'), { recursive: true });
    await mkdir(path.join(root, 'packages/simulator'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: '@example/suite',
        private: true,
        workspaces: ['packages/*'],
        scripts: { check: 'tsc --noEmit', test: 'bun test' },
      }),
    );
    await writeFile(
      path.join(root, 'packages/api/package.json'),
      JSON.stringify({
        name: '@example/api',
        scripts: {
          build: 'bun build src/index.ts --outdir dist',
          start: 'bun dist/index.js',
        },
      }),
    );
    await writeFile(
      path.join(root, 'packages/simulator/package.json'),
      JSON.stringify({
        name: '@example/simulator',
        scripts: { start: 'bun src/index.ts' },
      }),
    );
    await writeFile(path.join(root, 'scripts/release/declaration.ts'), 'export {};\n');

    const check = await declarationMigrationDoctorCheck(root);
    expect(check).not.toBeNull();
    expect(check?.detail).toContain("api: bunApi({ dir: 'packages/api' })");
    expect(check?.detail).not.toContain('simulator: bunApi');
  });
});
