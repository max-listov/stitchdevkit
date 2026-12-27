import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { updateManifestDependencySpec } from '../src/consumer-update/manifest-edit.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { createConsumerUpdatePlan } from '../src/consumer-update/plan.ts';
import { DEVKIT_PACKAGE_NAME } from '../src/package-identity.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

describe('locked-transaction and origin-suite consumer-update regressions', () => {
  test('installs nested standalone boundaries deepest-first so root prepare frozen-lockfile check succeeds', async () => {
    const input = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
    const templateDir = path.join(input.consumerRoot, 'packages/starter/template');
    await mkdir(templateDir, { recursive: true });
    await writeFile(
      path.join(templateDir, 'package.json'),
      `${JSON.stringify({ name: 'starter-template', private: true }, null, 2)}\n`,
    );
    await writeFile(
      path.join(input.consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'starter-monorepo',
          private: true,
          workspaces: ['packages/*'],
          scripts: {
            prepare: 'bun install --cwd packages/starter/template --frozen-lockfile',
          },
        },
        null,
        2,
      )}\n`,
    );
    input.declaration.packages.push({
      name: DEVKIT_PACKAGE_NAME,
      packageFile: 'packages/starter/template/package.json',
      section: 'devDependencies',
    });

    const installPlan = await createConsumerInstallPlan(input);
    expect((await applyPlanUnderTest(installPlan)).mode).toBe('applied');

    const next = await createSuiteFixture(
      tempRoot,
      releaseAfterMinimum(0, 1),
      {},
      input.origin,
    );
    const updatePlan = await createConsumerUpdatePlan({
      consumerRoot: input.consumerRoot,
      suiteManifestPath: next.suiteManifestPath,
      binding: next.binding,
    });
    expect((await applyPlanUnderTest(updatePlan)).mode).toBe('applied');
    expect(await readFile(path.join(templateDir, 'package.json'), 'utf8')).toContain(
      `stitchdevkit-${releaseAfterMinimum(0, 1)}.tgz`,
    );
    expect(
      await readFile(path.join(input.consumerRoot, 'package.json'), 'utf8'),
    ).toContain(`stitchdevkit-${releaseAfterMinimum(0, 1)}.tgz`);
  });

  test('initial install preserves compact single-line arrays when adding a new or empty devDependencies section', async () => {
    const input = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
    const compactWithoutSection = `{
  "name": "compact-fixture",
  "private": true,
  "keywords": ["alpha", "beta"],
  "workspaces": ["packages/*"],
  "release": {
    "audience": ["operators", "developers"]
  }
}
`;
    const packagePath = path.join(input.consumerRoot, 'package.json');
    await writeFile(packagePath, compactWithoutSection);

    const plan = await createConsumerInstallPlan(input);
    const plannedContent = plan.packageContents[packagePath];
    expect(plannedContent).toBeDefined();
    expect(plannedContent).toContain('"keywords": ["alpha", "beta"]');
    expect(plannedContent).toContain('"workspaces": ["packages/*"]');
    expect(plannedContent).toContain('"audience": ["operators", "developers"]');

    const compactEmptySection = `{
  "name": "compact-empty-section",
  "private": true,
  "keywords": ["alpha", "beta"],
  "devDependencies": {}
}
`;
    await writeFile(packagePath, compactEmptySection);
    const emptyPlan = await createConsumerInstallPlan(input);
    const emptyPlanned = emptyPlan.packageContents[packagePath];
    expect(emptyPlanned).toBeDefined();
    expect(emptyPlanned).toContain('"keywords": ["alpha", "beta"]');
    expect(emptyPlanned).toContain('"stitchdevkit":');
  });

  test('initial install succeeds on a monorepo with workspace-relative vendored file:../../ tarballs and cold cache', async () => {
    const input = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
    const vendorDir = path.join(input.consumerRoot, 'data/vendor/bundle');
    const viewerDir = path.join(input.consumerRoot, 'packages/aaa-viewer');
    const frontendDir = path.join(input.consumerRoot, 'packages/frontend');
    await mkdir(vendorDir, { recursive: true });
    await mkdir(viewerDir, { recursive: true });
    await mkdir(frontendDir, { recursive: true });

    const vendorPackages: ReadonlyArray<readonly [string, string]> = [
      ['vendor-alpha', '0.3.13'],
      ['vendor-beta', '0.1.0'],
    ];
    for (const [name, version] of vendorPackages) {
      const srcDir = path.join(input.root, `src-${name}`);
      await mkdir(srcDir, { recursive: true });
      await writeFile(
        path.join(srcDir, 'package.json'),
        `${JSON.stringify({ name, version, type: 'module', main: './index.js' }, null, 2)}\n`,
      );
      await writeFile(
        path.join(srcDir, 'index.js'),
        `export const id = '${name}@${version}';\n`,
      );
      await requireProcess(
        ['bun', 'pm', 'pack', '--destination', vendorDir, '--quiet'],
        srcDir,
      );
    }

    await writeFile(
      path.join(input.consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'origin-suite-monorepo',
          private: true,
          workspaces: ['packages/*'],
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(viewerDir, 'package.json'),
      `${JSON.stringify(
        {
          name: '@example/aaa-viewer',
          version: '1.0.0',
          private: true,
          peerDependencies: {
            'vendor-alpha': '*',
            'vendor-beta': '*',
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(frontendDir, 'package.json'),
      `${JSON.stringify(
        {
          name: '@example/frontend',
          version: '1.0.0',
          private: true,
          dependencies: {
            '@example/aaa-viewer': 'workspace:*',
            'vendor-alpha': 'file:../../data/vendor/bundle/vendor-alpha-0.3.13.tgz',
            'vendor-beta': 'file:../../data/vendor/bundle/vendor-beta-0.1.0.tgz',
          },
        },
        null,
        2,
      )}\n`,
    );

    /* Generate bun.lock + node_modules in an isolated cache so initial adoption faces a cold cache. */
    await requireProcess(['bun', 'install'], input.consumerRoot, {
      environmentWith: { BUN_INSTALL_CACHE_DIR: path.join(input.root, 'initial-cache') },
    });

    const installPlan = await createConsumerInstallPlan(input);
    expect((await applyPlanUnderTest(installPlan)).mode).toBe('applied');
  });

  test('updateManifestDependencySpec never emits duplicate section keys on string-value collision and preserves CRLF', () => {
    const collidingSection = `{
  "name": "consumer",
  "description": "devDependencies",
  "version": "1.0.0",
  "keywords": ["alpha", "beta"],
  "devDependencies": {
    "stitchdevkit": "${releaseAfterMinimum(1)}"
  }
}
`;
    const parsedSection = JSON.parse(collidingSection);
    const updatedSection = updateManifestDependencySpec({
      text: collidingSection,
      section: 'devDependencies',
      name: DEVKIT_PACKAGE_NAME,
      spec: releaseAfterMinimum(2),
      expected: {
        ...parsedSection,
        devDependencies: {
          ...parsedSection.devDependencies,
          stitchdevkit: releaseAfterMinimum(2),
        },
      },
    });
    expect(updatedSection.match(/"devDependencies"\s*:/gu)?.length).toBe(1);
    expect(updatedSection).toBe(
      collidingSection.replace(
        `"${releaseAfterMinimum(1)}"`,
        `"${releaseAfterMinimum(2)}"`,
      ),
    );

    /* Defensive negative control: an existing non-empty section that setJsonMember cannot splice falls back without duplicating the key. */
    const compactExistingSection = `{\n  "name": "consumer",\n  "devDependencies": {"stitchdevkit": "${releaseAfterMinimum(1)}"},\n  "keywords": ["alpha", "beta"]\n}\n`;
    const parsedCompact = JSON.parse(compactExistingSection);
    const updatedCompact = updateManifestDependencySpec({
      text: compactExistingSection,
      section: 'devDependencies',
      name: DEVKIT_PACKAGE_NAME,
      spec: releaseAfterMinimum(2),
      expected: {
        ...parsedCompact,
        devDependencies: { stitchdevkit: releaseAfterMinimum(2) },
      },
    });
    expect(updatedCompact.match(/"devDependencies"\s*:/gu)?.length).toBe(1);
    expect(JSON.parse(updatedCompact).devDependencies.stitchdevkit).toBe(
      releaseAfterMinimum(2),
    );

    /* Existing non-object section cannot be duplicated by spliceSectionEntry either. */
    const nonObjectSection =
      '{\n  "name": "consumer",\n  "devDependencies": null,\n  "keywords": ["alpha", "beta"]\n}\n';
    const updatedFromNull = updateManifestDependencySpec({
      text: nonObjectSection,
      section: 'devDependencies',
      name: DEVKIT_PACKAGE_NAME,
      spec: releaseAfterMinimum(2),
      expected: {
        name: 'consumer',
        devDependencies: { stitchdevkit: releaseAfterMinimum(2) },
        keywords: ['alpha', 'beta'],
      },
    });
    expect(updatedFromNull.match(/"devDependencies"\s*:/gu)?.length).toBe(1);
    expect(JSON.parse(updatedFromNull).devDependencies.stitchdevkit).toBe(
      releaseAfterMinimum(2),
    );

    const crlfManifest = [
      '{',
      '  "name": "crlf-consumer",',
      '  "keywords": ["alpha", "beta"],',
      '  "devDependencies": {',
      `    "stitchdevkit": "${releaseAfterMinimum(1)}"`,
      '  }',
      '}',
      '',
    ].join('\r\n');
    const parsedCrlf = JSON.parse(crlfManifest);
    const updatedCrlf = updateManifestDependencySpec({
      text: crlfManifest,
      section: 'devDependencies',
      name: DEVKIT_PACKAGE_NAME,
      spec: releaseAfterMinimum(2),
      expected: {
        ...parsedCrlf,
        devDependencies: { stitchdevkit: releaseAfterMinimum(2) },
      },
    });
    expect(updatedCrlf).toBe(
      crlfManifest.replace(`"${releaseAfterMinimum(1)}"`, `"${releaseAfterMinimum(2)}"`),
    );
    expect(updatedCrlf.replaceAll('\r\n', '')).not.toContain('\n');
  });

  test('refuses a symlinked bunfig.toml escaping consumerRoot during workspace tarball cache warmup', async () => {
    const input = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
    const vendorDir = path.join(input.consumerRoot, 'data/vendor/bundle');
    const frontendDir = path.join(input.consumerRoot, 'packages/frontend');
    await mkdir(vendorDir, { recursive: true });
    await mkdir(frontendDir, { recursive: true });

    const srcDir = path.join(input.root, 'src-vendor-alpha');
    await mkdir(srcDir, { recursive: true });
    await writeFile(
      path.join(srcDir, 'package.json'),
      `${JSON.stringify({ name: 'vendor-alpha', version: '0.3.13', main: './index.js' }, null, 2)}\n`,
    );
    await writeFile(path.join(srcDir, 'index.js'), 'export const v = 1;\n');
    await requireProcess(
      ['bun', 'pm', 'pack', '--destination', vendorDir, '--quiet'],
      srcDir,
    );

    const outsideConfig = path.join(input.root, 'outside-bunfig.toml');
    await writeFile(outsideConfig, '[install]\n');
    await symlink(outsideConfig, path.join(input.consumerRoot, 'bunfig.toml'));
    await writeFile(
      path.join(input.consumerRoot, 'package.json'),
      `${JSON.stringify({ name: 'escape-bunfig-mono', private: true, workspaces: ['packages/*'] }, null, 2)}\n`,
    );
    await writeFile(
      path.join(frontendDir, 'package.json'),
      `${JSON.stringify(
        {
          name: '@example/frontend',
          version: '1.0.0',
          private: true,
          dependencies: {
            'vendor-alpha': 'file:../../data/vendor/bundle/vendor-alpha-0.3.13.tgz',
          },
        },
        null,
        2,
      )}\n`,
    );

    const installPlan = await createConsumerInstallPlan(input);
    await expect(applyPlanUnderTest(installPlan)).rejects.toThrow(
      'escapes consumer root',
    );
  });

  test('rolls back both nested standalone boundary and root cleanly when root prepare fails after nested boundary installed', async () => {
    const input = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
    const templateDir = path.join(input.consumerRoot, 'packages/starter/template');
    await mkdir(templateDir, { recursive: true });
    await writeFile(
      path.join(templateDir, 'package.json'),
      `${JSON.stringify({ name: 'starter-template', private: true }, null, 2)}\n`,
    );
    await writeFile(
      path.join(input.consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'starter-monorepo',
          private: true,
          workspaces: ['packages/*'],
        },
        null,
        2,
      )}\n`,
    );
    input.declaration.packages.push({
      name: DEVKIT_PACKAGE_NAME,
      packageFile: 'packages/starter/template/package.json',
      section: 'devDependencies',
    });

    const installPlan = await createConsumerInstallPlan(input);
    expect((await applyPlanUnderTest(installPlan)).mode).toBe('applied');

    const rootPkgPath = path.join(input.consumerRoot, 'package.json');
    const rootParsed = JSON.parse(await readFile(rootPkgPath, 'utf8'));
    /* Fail only on the upgraded manifest so restoring the minimum's rolls back cleanly. */
    const conditionalFailPrepare = `bun -e "process.exit(require('./package.json').devDependencies.stitchdevkit.includes('${releaseAfterMinimum(0, 1)}') ? 19 : 0)"`;
    await writeFile(
      rootPkgPath,
      `${JSON.stringify({ ...rootParsed, scripts: { prepare: conditionalFailPrepare } }, null, 2)}\n`,
    );
    const rootPkgBefore = await readFile(rootPkgPath, 'utf8');
    const rootLockBefore = await readFile(
      path.join(input.consumerRoot, 'bun.lock'),
      'utf8',
    );
    const templatePkgPath = path.join(templateDir, 'package.json');
    const templatePkgBefore = await readFile(templatePkgPath, 'utf8');
    const templateLockBefore = await readFile(path.join(templateDir, 'bun.lock'), 'utf8');

    const next = await createSuiteFixture(
      tempRoot,
      releaseAfterMinimum(0, 1),
      {},
      input.origin,
    );
    const updatePlan = await createConsumerUpdatePlan({
      consumerRoot: input.consumerRoot,
      suiteManifestPath: next.suiteManifestPath,
      binding: next.binding,
    });

    const failure = await applyPlanUnderTest(updatePlan).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    /* Must NOT be AggregateError from incomplete rollback — rollback of nested + root must succeed cleanly! */
    expect(failure).not.toBeInstanceOf(AggregateError);
    expect(failure instanceof Error ? failure.message : '').toContain('exited with 19');

    expect(await readFile(rootPkgPath, 'utf8')).toBe(rootPkgBefore);
    expect(await readFile(path.join(input.consumerRoot, 'bun.lock'), 'utf8')).toBe(
      rootLockBefore,
    );
    expect(await readFile(templatePkgPath, 'utf8')).toBe(templatePkgBefore);
    expect(await readFile(path.join(templateDir, 'bun.lock'), 'utf8')).toBe(
      templateLockBefore,
    );
    const restoredTemplateDevkit = JSON.parse(
      await readFile(
        path.join(templateDir, 'node_modules', DEVKIT_PACKAGE_NAME, 'package.json'),
        'utf8',
      ),
    );
    const restoredRootDevkit = JSON.parse(
      await readFile(
        path.join(
          input.consumerRoot,
          'node_modules',
          DEVKIT_PACKAGE_NAME,
          'package.json',
        ),
        'utf8',
      ),
    );
    expect(restoredTemplateDevkit.version).toBe(MINIMUM_CONSUMER_RELEASE);
    expect(restoredRootDevkit.version).toBe(MINIMUM_CONSUMER_RELEASE);
  });
});
