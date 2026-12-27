import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import {
  formatMechanicalMigrations,
  runConsumerMechanicalMigrations,
} from '../src/consumer-update/mechanical-migrations.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { formatConsumerUpdateOutcome } from '../src/consumer-update/report.ts';
import { consumerUpdateResult } from '../src/consumer-update/schemas.ts';
import { planConsumerUpdate } from '../src/consumer-update/update.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();
const QUALITY_ROOT = path.resolve(import.meta.dir, '../quality');

const LEGACY_DECLARATION = `import { defineManagedApplicationRelease } from 'stitchdevkit/release';

export const managedApplicationRelease = defineManagedApplicationRelease({
  application: {
    id: 'demo-service',
    scripts: {
      check: 'check',
      lint: 'lint:repo',
      test: 'test',
      build: 'build',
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

console.error('custom pre-release audit');
await runReleaseProjectCommand({
  declaration: { managedApplicationRelease },
  projectRoot: path.resolve(import.meta.dir, '../..'),
  args: Bun.argv.slice(2),
});
`;

async function seedLegacyConsumer(root: string): Promise<void> {
  await mkdir(path.join(root, 'scripts/release'), { recursive: true });
  await mkdir(path.join(root, '.devkit/plugins'), { recursive: true });

  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'example-consumer',
        private: true,
        scripts: {
          'release:explain': 'bun scripts/release/runner.ts explain --json',
          'release:check': 'bun run scripts/release/runner.ts check',
          'release:deploy': 'bun ./scripts/release/runner.ts deploy',
          test: 'bun test',
        },
      },
      null,
      2,
    )}\n`,
  );

  await writeFile(
    path.join(root, 'scripts/release/project-config.ts'),
    LEGACY_DECLARATION,
  );
  await writeFile(path.join(root, 'scripts/release/runner.ts'), BOILERPLATE_RUNNER);

  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: { repositoryId: 'fixture/example-consumer' },
        rules: {
          fieldOrder: ['title', 'status'],
          biomeProfile: 'strict',
          boundaries: {
            uiPrimitives: ['src/ui'],
            mcpAdapter: [],
            apiPathPrefix: null,
          },
        },
      },
      null,
      2,
    )}\n`,
  );

  await writeFile(
    path.join(root, 'biome.json'),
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
  // Stale rendered plugin + stale copy of an obsolete/non-parametrised .grit rule.
  await writeFile(
    path.join(root, '.devkit/plugins/no-raw-ui-primitives.grit'),
    '// outdated plugin text\n',
  );
  await writeFile(
    path.join(root, '.devkit/plugins/obsolete-local-copy.grit'),
    '// stale plugin copy\n',
  );
  await writeFile(
    path.join(root, '.devkit/plugins/restricted-imports.json'),
    '{"stale":true}\n',
  );
}

describe('consumer-update automatic mechanical migrations', () => {
  test('dry-run plans all mechanical migrations without mutating files, apply performs them, and repeat apply is idempotent with 0 changes', async () => {
    const root = await tempRoot('consumer-mech-');
    await seedLegacyConsumer(root);

    const beforePassport = await readFile(path.join(root, '.passport.json'), 'utf8');
    const beforeDecl = await readFile(
      path.join(root, 'scripts/release/project-config.ts'),
      'utf8',
    );
    const beforePkg = await readFile(path.join(root, 'package.json'), 'utf8');
    const beforePlugin = await readFile(
      path.join(root, '.devkit/plugins/no-raw-ui-primitives.grit'),
      'utf8',
    );

    const preview = await runConsumerMechanicalMigrations({
      consumerRoot: root,
      mode: 'dry-run',
      qualityPackageRoot: QUALITY_ROOT,
    });
    expect(preview.map((m) => [m.id, m.status])).toEqual([
      ['align-passport', 'planned'],
      ['migrate-lint-to-universal-gates', 'planned'],
      ['retire-boilerplate-release-runner', 'planned'],
      ['rerender-quality-plugins', 'planned'],
    ]);
    // Dry-run must not mutate a single byte on disk.
    expect(await readFile(path.join(root, '.passport.json'), 'utf8')).toBe(
      beforePassport,
    );
    expect(
      await readFile(path.join(root, 'scripts/release/project-config.ts'), 'utf8'),
    ).toBe(beforeDecl);
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(beforePkg);
    expect(await Bun.file(path.join(root, 'scripts/release/runner.ts')).exists()).toBe(
      true,
    );
    expect(
      await readFile(
        path.join(root, '.devkit/plugins/no-raw-ui-primitives.grit'),
        'utf8',
      ),
    ).toBe(beforePlugin);

    // Apply all mechanical migrations.
    const applied = await runConsumerMechanicalMigrations({
      consumerRoot: root,
      mode: 'apply',
      qualityPackageRoot: QUALITY_ROOT,
    });
    expect(applied.map((m) => [m.id, m.status])).toEqual([
      ['align-passport', 'applied'],
      ['migrate-lint-to-universal-gates', 'applied'],
      ['retire-boilerplate-release-runner', 'applied'],
      ['rerender-quality-plugins', 'applied'],
    ]);

    // Verify passport alignment.
    const passportAfter = JSON.parse(
      await readFile(path.join(root, '.passport.json'), 'utf8'),
    );
    expect(passportAfter.rules.fieldOrder).toBeUndefined();
    expect(passportAfter.rules.biomeProfile).toBe('strict');

    // Verify scripts.lint -> universalGates migration.
    const declAfter = await readFile(
      path.join(root, 'scripts/release/project-config.ts'),
      'utf8',
    );
    expect(declAfter).not.toMatch(/\blint:\s*['"]/);
    expect(declAfter).toContain('{ id: \'lint\', script: "lint:repo" }');

    // Verify boilerplate runner removal + package.json rewrite.
    expect(await Bun.file(path.join(root, 'scripts/release/runner.ts')).exists()).toBe(
      false,
    );
    const pkgAfter = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    expect(pkgAfter.scripts).toEqual({
      'release:explain': 'devkit explain --json',
      'release:check': 'devkit check',
      'release:deploy': 'devkit deploy',
      test: 'bun test',
    });

    // Verify .devkit/plugins re-rendered and stale copy removed.
    const pluginFiles = (await readdir(path.join(root, '.devkit/plugins'))).sort();
    expect(pluginFiles).not.toContain('obsolete-local-copy.grit');
    expect(pluginFiles).toContain('restricted-imports.json');
    expect(
      await readFile(
        path.join(root, '.devkit/plugins/no-raw-ui-primitives.grit'),
        'utf8',
      ),
    ).not.toBe(beforePlugin);

    // Summary formatting is human-readable and lists every migration.
    const lines = formatMechanicalMigrations(applied);
    expect(lines[0]).toBe('Mechanical migrations (4):');
    expect(lines.join('\n')).toContain('[applied] rerender-quality-plugins:');

    // Idempotency proof: re-running apply on an already-migrated repo produces 0 changes!
    const secondRun = await runConsumerMechanicalMigrations({
      consumerRoot: root,
      mode: 'apply',
      qualityPackageRoot: QUALITY_ROOT,
    });
    expect(secondRun).toEqual([]);
    expect(formatMechanicalMigrations(secondRun)).toEqual([]);
  });

  test('appends scripts.lint into an existing universalGates array without duplicating entries', async () => {
    const root = await tempRoot('consumer-lint-merge-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      `import { defineManagedApplicationRelease } from 'stitchdevkit/release';

export const project = defineManagedApplicationRelease({
  project: 'demo',
  product: 'demo',
  environment: 'production',
  application: {
    unit: 'demo',
    universalGates: [{ id: 'policy', script: 'policy' }],
    scripts: {
      check: 'check',
      lint: 'lint:all',
      test: 'test',
    },
  },
});
`,
    );

    const applied = await runConsumerMechanicalMigrations({
      consumerRoot: root,
      mode: 'apply',
      includePassport: false,
      includeQualityPlugins: false,
    });
    expect(applied).toHaveLength(1);
    expect(applied[0]?.id).toBe('migrate-lint-to-universal-gates');
    expect(applied[0]?.status).toBe('applied');
    const updated = await readFile(
      path.join(root, 'scripts/release/project-config.ts'),
      'utf8',
    );
    expect(updated).not.toMatch(/\blint:\s*['"]/);
    expect(updated).toContain("{ id: 'policy', script: 'policy' }");
    expect(updated).toContain('{ id: \'lint\', script: "lint:all" }');
  });

  test('negative controls: preserves custom runner.ts with warning and never corrupts invalid project files', async () => {
    const root = await tempRoot('consumer-mech-neg-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(root, '.devkit/plugins'), { recursive: true });

    const originalPkg = `${JSON.stringify(
      {
        name: 'custom-consumer',
        private: true,
        scripts: {
          'release:deploy': 'bun scripts/release/runner.ts deploy',
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(path.join(root, 'package.json'), originalPkg);
    await writeFile(path.join(root, 'scripts/release/runner.ts'), CUSTOM_RUNNER);
    const brokenDecl = 'export const project = defineManagedApplicationRelease({ ;;;\n';
    await writeFile(path.join(root, 'scripts/release/project-config.ts'), brokenDecl);
    const brokenPassport = '{ "schemaVersion": 1, broken json\n';
    await writeFile(path.join(root, '.passport.json'), brokenPassport);

    const outcome = await runConsumerMechanicalMigrations({
      consumerRoot: root,
      mode: 'apply',
      qualityPackageRoot: QUALITY_ROOT,
    });

    // Every step fails safe with a warning and touches zero files.
    const byId = new Map(outcome.map((m) => [m.id, m]));
    expect(byId.get('retire-boilerplate-release-runner')?.status).toBe('warning');
    expect(byId.get('retire-boilerplate-release-runner')?.detail).toContain(
      'custom logic',
    );
    expect(byId.get('migrate-lint-to-universal-gates')?.status).toBe('warning');
    expect(byId.get('align-passport')?.status).toBe('warning');
    expect(byId.get('rerender-quality-plugins')?.status).toBe('warning');

    // Verify zero files were deleted or modified.
    expect(await readFile(path.join(root, 'scripts/release/runner.ts'), 'utf8')).toBe(
      CUSTOM_RUNNER,
    );
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(originalPkg);
    expect(
      await readFile(path.join(root, 'scripts/release/project-config.ts'), 'utf8'),
    ).toBe(brokenDecl);
    expect(await readFile(path.join(root, '.passport.json'), 'utf8')).toBe(
      brokenPassport,
    );
  });

  test('planConsumerUpdate surfaces planned mechanical migrations in appliedMigrations and summary output', async () => {
    const current = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE, {
      stitchkit: '0.109.0',
    });
    await applyPlanUnderTest(await createConsumerInstallPlan(current));
    const next = await createSuiteFixture(
      tempRoot,
      releaseAfterMinimum(1),
      { stitchkit: '0.109.0' },
      current.origin,
    );
    await mkdir(path.join(current.consumerRoot, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(current.consumerRoot, 'scripts/release/project-config.ts'),
      LEGACY_DECLARATION,
    );
    await writeFile(
      path.join(current.consumerRoot, 'scripts/release/runner.ts'),
      BOILERPLATE_RUNNER,
    );

    const { plan, staleReferences, digestScan } = await planConsumerUpdate({
      consumerRoot: current.consumerRoot,
      suiteManifestPath: next.suiteManifestPath,
      binding: next.binding,
    });
    const result = consumerUpdateResult(plan, 'dry-run', staleReferences, digestScan);
    expect(result.appliedMigrations.map((m) => [m.id, m.status])).toEqual([
      ['migrate-lint-to-universal-gates', 'planned'],
      ['retire-boilerplate-release-runner', 'planned'],
    ]);
    const summary = formatConsumerUpdateOutcome(result);
    expect(summary).toContain('Mechanical migrations (2):');
    expect(summary).toContain('[planned] migrate-lint-to-universal-gates:');
    expect(summary).toContain('[planned] retire-boilerplate-release-runner:');
    // Planning never mutates files on disk.
    expect(
      await Bun.file(
        path.join(current.consumerRoot, 'scripts/release/runner.ts'),
      ).exists(),
    ).toBe(true);
  });

  test('retire-boilerplate-release-runner matches extensionless local declaration imports and rewrites scripts to unified devkit', async () => {
    const root = await tempRoot('mech-runner-extensionless-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify(
        {
          name: 'extensionless-consumer',
          private: true,
          scripts: {
            'release:check': 'bun scripts/release/runner.ts check',
            deploy: 'bun run ./scripts/release/runner.ts deploy',
            'epoch:due': 'bun scripts/release/runner.ts epoch due --json',
            'release:bundle': 'bun scripts/release/runner.ts bundle',
            test: 'bun test',
          },
        },
        null,
        2,
      ),
    );
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      "export const managedApplicationRelease = { id: 'demo' };\n",
    );
    await writeFile(
      path.join(root, 'scripts/release/runner.ts'),
      [
        "import path from 'node:path';",
        "import { runReleaseProjectCommand } from 'stitchdevkit/release';",
        "import { managedApplicationRelease } from './project-config';",
        '',
        'await runReleaseProjectCommand({',
        '  declaration: { managedApplicationRelease },',
        "  projectRoot: path.resolve(import.meta.dir, '../..'),",
        '  args: Bun.argv.slice(2),',
        '});',
        '',
      ].join('\n'),
    );

    const applied = await runConsumerMechanicalMigrations({
      consumerRoot: root,
      mode: 'apply',
      qualityPackageRoot: QUALITY_ROOT,
    });
    expect(
      applied.find((m) => m.id === 'retire-boilerplate-release-runner'),
    ).toMatchObject({
      id: 'retire-boilerplate-release-runner',
      status: 'applied',
    });
    expect(await Bun.file(path.join(root, 'scripts/release/runner.ts')).exists()).toBe(
      false,
    );
    const pkgAfter = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    expect(pkgAfter.scripts).toEqual({
      'release:check': 'devkit check',
      deploy: 'devkit deploy',
      'epoch:due': 'devkit release epoch due --json',
      'release:bundle': 'devkit release bundle',
      test: 'bun test',
    });

    /* Negative control: an extensionless import of a non-declaration local module stays custom. */
    const customRoot = await tempRoot('mech-runner-custom-extensionless-');
    await mkdir(path.join(customRoot, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(customRoot, 'package.json'),
      JSON.stringify({ name: 'custom-consumer', private: true }),
    );
    await writeFile(
      path.join(customRoot, 'scripts/release/project-config.ts'),
      "export const managedApplicationRelease = { id: 'demo' };\n",
    );
    await writeFile(
      path.join(customRoot, 'scripts/release/runner.ts'),
      [
        "import { runReleaseProjectCommand } from 'stitchdevkit/release';",
        "import { managedApplicationRelease } from './project-config';",
        "import { extra } from './custom-helper';",
        'await runReleaseProjectCommand({ declaration: { managedApplicationRelease }, projectRoot: extra, args: Bun.argv.slice(2) });',
        '',
      ].join('\n'),
    );
    const customApplied = await runConsumerMechanicalMigrations({
      consumerRoot: customRoot,
      mode: 'apply',
      qualityPackageRoot: QUALITY_ROOT,
    });
    expect(
      customApplied.find((m) => m.id === 'retire-boilerplate-release-runner')?.status,
    ).toBe('warning');
    expect(
      await Bun.file(path.join(customRoot, 'scripts/release/runner.ts')).exists(),
    ).toBe(true);
  });

  test('rerenderQualityPlugins returns a structured warning instead of ENOENT when quality plugin templates are unavailable', async () => {
    const root = await tempRoot('mech-missing-plugins-root-');
    await mkdir(path.join(root, '.devkit/plugins'), { recursive: true });
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/no-node-modules' },
        rules: {
          biomeProfile: 'strict',
          boundaries: {
            uiPrimitives: ['src/ui'],
            mcpAdapter: [],
            apiPathPrefix: null,
          },
        },
      }),
    );
    await writeFile(
      path.join(root, 'biome.json'),
      JSON.stringify({ plugins: ['.devkit/plugins/no-as-type-assertion.grit'] }),
    );
    const absentQualityRoot = path.join(root, 'nonexistent-bunfs-quality');

    const outcome = await runConsumerMechanicalMigrations({
      consumerRoot: root,
      mode: 'dry-run',
      qualityPackageRoot: absentQualityRoot,
      includePassport: false,
    });
    expect(outcome).toHaveLength(1);
    expect(outcome[0]).toMatchObject({
      id: 'rerender-quality-plugins',
      status: 'warning',
    });
    expect(outcome[0]?.detail).toContain('unavailable');
  });
});
