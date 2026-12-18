import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { requireProcessSync, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { buildNpmUpdatePlan } from '../release/src/consumer-update/npm-update-plan.ts';
import { openConsumerUpdateRun } from '../release/src/consumer-update/run-state.ts';
import type { GithubReleasesNodeUpdateSource } from '../release/src/node/update/source-github-releases.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../src/consumer-dev-delivery.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { lstatOrNull } from '../src/fs-presence.ts';
import { isLegacyTrialSpec } from '../src/legacy-consumer-forms.ts';
import { inspectLegacyConsumerForms } from '../src/legacy-consumer-inspect.ts';
import { previewPackage } from '../src/package-preview-add.ts';
import { retirePackagePreview } from '../src/package-preview-retire.ts';

const tempRoot = temporaryRoots();
const SOURCE = { commit: 'b'.repeat(40), dirty: false };
const noInstall = async () => {};

async function packMinimal(
  root: string,
  name: string,
  version: string,
  body = 'export const ok = 1;\n',
): Promise<{ path: string; sha256: string; bytes: Uint8Array }> {
  const src = path.join(root, `_src_${name}_${version}`);
  const out = path.join(root, `_out_${name}_${version}`);
  await mkdir(src, { recursive: true });
  await mkdir(out, { recursive: true });
  await writeFile(
    path.join(src, 'package.json'),
    JSON.stringify({ name, version, main: 'index.js' }),
  );
  await writeFile(path.join(src, 'index.js'), body);
  expect(
    (await runProcess(['bun', 'pm', 'pack', '--destination', out, '--quiet'], src))
      .exitCode,
  ).toBe(0);
  const [file] = (await readdir(out)).filter((e) => e.endsWith('.tgz'));
  const full = path.join(out, file ?? '');
  const bytes = new Uint8Array(await readFile(full));
  return { path: full, sha256: sha256Hex(bytes), bytes };
}

function initGit(root: string): void {
  requireProcessSync(['git', 'init', '-q'], root);
  requireProcessSync(['git', 'config', 'user.email', 'test@example.com'], root);
  requireProcessSync(['git', 'config', 'user.name', 'Test'], root);
  requireProcessSync(['git', 'add', '.'], root);
  requireProcessSync(['git', 'commit', '-q', '-m', 'init'], root);
}

describe('legacy consumer form detection, migration, and cleanup', () => {
  test('migrates stacked trials without prefix collision, keeps shared git exclude lines until empty, and retires archive-less trials', async () => {
    const work = await tempRoot('legacy-trial-stack-');
    const kit = await packMinimal(work, 'sample-kit', '1.0.0');
    const root = path.join(work, 'repo');
    await mkdir(path.join(root, '.devkit/trials'), { recursive: true });
    await mkdir(path.join(root, 'packages/app'), { recursive: true });

    const kitArchiveRel = `.devkit/trials/sample-kit-${kit.sha256.slice(0, 12)}.tgz`;
    const uiArchiveRel = `.devkit/trials/sample-kit-ui-${'a'.repeat(12)}.tgz`;
    await writeFile(path.join(root, kitArchiveRel), kit.bytes);
    await writeFile(path.join(root, uiArchiveRel), 'ui-bytes');

    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'repo',
          private: true,
          workspaces: {
            packages: ['packages/*'],
            catalogs: {
              'devkit-trial': {
                'sample-kit': `file:${kitArchiveRel}`,
                'sample-kit-ui': `file:${uiArchiveRel}`,
              },
            },
          },
          dependencies: {
            'sample-kit': 'catalog:devkit-trial',
            'sample-kit-ui': 'catalog:devkit-trial',
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, 'packages/app/package.json'),
      `${JSON.stringify(
        {
          name: '@repo/app',
          dependencies: { 'sample-kit': 'catalog:devkit-trial' },
        },
        null,
        2,
      )}\n`,
    );
    /* Receipt includes addedRootPin for sample-kit (root added mid-trial). */
    await writeFile(
      path.join(root, '.devkit/trials/sample-kit.json'),
      JSON.stringify({
        schema: 'package-trial/v1',
        name: 'sample-kit',
        version: '1.0.0',
        archive: kitArchiveRel,
        sha256: kit.sha256,
        source: { kind: 'archive' },
        manifests: ['package.json', 'packages/app/package.json'],
        packageJson: JSON.stringify({ name: 'repo' }),
        bunLock: null,
        extraPackageJsons: {
          'packages/app/package.json': JSON.stringify({
            name: '@repo/app',
            dependencies: { 'sample-kit': '^0.9.0' },
          }),
        },
        addedRootPin: { section: 'dependencies', spec: '0.9.5' },
        installedAt: '2026-12-17T00:00:00.000Z',
      }),
    );
    await writeFile(
      path.join(root, '.devkit/trials/sample-kit-ui.json'),
      JSON.stringify({
        schema: 'package-trial/v1',
        name: 'sample-kit-ui',
        version: '2.0.0',
        archive: uiArchiveRel,
        sha256: 'a'.repeat(64),
        source: { kind: 'archive' },
        manifests: ['package.json'],
        packageJson: JSON.stringify({
          name: 'repo',
          dependencies: { 'sample-kit-ui': '1.8.0' },
        }),
        bunLock: null,
        installedAt: '2026-12-17T00:00:00.000Z',
      }),
    );
    initGit(root);
    const excludeFile = path.join(root, '.git/info/exclude');
    await writeFile(
      excludeFile,
      [
        '# keep me',
        '# stitchdevkit-dev-delivery:start',
        '/.devkit/trials/',
        '/.devkit/dev-tarballs/',
        '# stitchdevkit-dev-delivery:end',
        '',
      ].join('\n'),
    );

    const findings = await inspectLegacyConsumerForms(root);
    expect(findings.some((f) => f.packageName === 'sample-kit')).toBe(true);
    expect(
      findings.find((f) => f.packageName === 'sample-kit')?.migrationCommand,
    ).toContain(`devkit preview add ${kitArchiveRel} --confirm`);
    expect(
      findings.find((f) => f.packageName === 'sample-kit')?.migrationCommand,
    ).toContain('devkit preview retire sample-kit --confirm');
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      'release-package-trial-refused',
    );
    const doc = await doctorConsumer({ root });
    expect(doc.checks.some((c) => c.id === 'legacy-preview-form')).toBe(true);
    expect(doc.nextCommand).toContain('devkit preview');

    /* Migrate sample-kit to vendor/ preview; sample-kit-ui archive & catalog entry must stay intact. */
    const migrated = await previewPackage({
      consumerRoot: root,
      source: path.join(root, kitArchiveRel),
      confirm: true,
      treeSource: SOURCE,
      install: noInstall,
    });
    expect(migrated.receipt.declaredSpecs).toEqual({
      'package.json': '0.9.5',
      'packages/app/package.json': '^0.9.0',
    });
    expect(migrated.receipt.npmVersion).toBe('0.9.5');
    expect(await Bun.file(path.join(root, kitArchiveRel)).exists()).toBe(false);
    expect(await Bun.file(path.join(root, uiArchiveRel)).exists()).toBe(true);
    const rootAfterKit = JSON.parse(
      await readFile(path.join(root, 'package.json'), 'utf8'),
    );
    expect(rootAfterKit.workspaces.catalogs['devkit-trial']).toEqual({
      'sample-kit-ui': `file:${uiArchiveRel}`,
    });
    /* Single exclude block still keeps /.devkit/trials/ while sample-kit-ui remains. */
    expect(await readFile(excludeFile, 'utf8')).toContain('/.devkit/trials/');

    /* Delete sample-kit-ui archive and retire directly to npm via one command (no .devkit/previews receipt). */
    await Bun.file(path.join(root, uiArchiveRel)).unlink();
    const retiredUi = await retirePackagePreview({
      consumerRoot: root,
      name: 'sample-kit-ui',
      confirm: true,
      install: noInstall,
    });
    expect(retiredUi.status).toBe('retired');
    const rootAfterUi = JSON.parse(
      await readFile(path.join(root, 'package.json'), 'utf8'),
    );
    expect(rootAfterUi.dependencies['sample-kit-ui']).toBe('1.8.0');
    expect(rootAfterUi.workspaces.catalogs).toBeUndefined();
    expect(rootAfterUi.workspaces.packages).toEqual(['packages/*']);
    expect(await lstatOrNull(path.join(root, '.devkit/trials'))).toBeNull();
    /* /.devkit/trials/ was removed, while /.devkit/dev-tarballs/ inside the same block survived. */
    const excludeAfterUi = await readFile(excludeFile, 'utf8');
    expect(excludeAfterUi).not.toContain('/.devkit/trials/');
    expect(excludeAfterUi).toContain('/.devkit/dev-tarballs/');
    expect(excludeAfterUi).toContain('# keep me');
  });

  test('migrates legacy .devkit/devkit-preview.json in place, preserves npmVersion, and rolls back archive on failure', async () => {
    const work = await tempRoot('legacy-devkit-preview-');
    const dk = await packMinimal(work, 'stitchdevkit', '0.319.0');
    const root = path.join(work, 'repo');
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await mkdir(path.join(root, 'vendor/stitchdevkit'), { recursive: true });
    const archiveRel = `vendor/stitchdevkit/stitchdevkit-preview-${dk.sha256.slice(0, 12)}.tgz`;
    await writeFile(path.join(root, archiveRel), dk.bytes);
    await writeFile(
      path.join(root, '.devkit/devkit-preview.json'),
      JSON.stringify({
        schema: 'consumer-devkit-preview/v1',
        version: '0.319.0',
        buildHash: dk.sha256,
        npmVersion: '0.313.2',
        source: { commit: 'c'.repeat(40), dirty: true },
        installedAt: '2026-12-17T00:00:00.000Z',
      }),
    );
    const origPkg = `${JSON.stringify(
      {
        name: 'repo',
        private: true,
        devDependencies: { stitchdevkit: `file:${archiveRel}` },
      },
      null,
      2,
    )}\n`;
    await writeFile(path.join(root, 'package.json'), origPkg);

    /* Failed same-path install restores package.json and keeps the pre-existing archive and legacy receipt intact. */
    await expect(
      previewPackage({
        consumerRoot: root,
        source: path.join(root, archiveRel),
        confirm: true,
        install: async () => {
          throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(origPkg);
    expect(sha256Hex(await readFile(path.join(root, archiveRel)))).toBe(dk.sha256);
    expect(await Bun.file(path.join(root, '.devkit/devkit-preview.json')).exists()).toBe(
      true,
    );
    expect(
      await Bun.file(path.join(root, '.devkit/previews/stitchdevkit.json')).exists(),
    ).toBe(false);

    /* Successful migration writes file:./vendor/... and unified receipt preserving npmVersion 0.313.2. */
    const ok = await previewPackage({
      consumerRoot: root,
      source: path.join(root, archiveRel),
      confirm: true,
      install: noInstall,
    });
    expect(ok.receipt.npmVersion).toBe('0.313.2');
    expect(ok.receipt.declaredSpecs).toEqual({ 'package.json': '0.313.2' });
    expect(
      JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).devDependencies
        .stitchdevkit,
    ).toBe(`file:./${archiveRel}`);
    expect(await Bun.file(path.join(root, '.devkit/devkit-preview.json')).exists()).toBe(
      false,
    );
  });

  test('detects edge-case legacy markers without false positives and plans mixed legacy npm-update including override-only root', async () => {
    const root = await tempRoot('legacy-mixed-');
    expect(isLegacyTrialSpec('file:../../.devkit/trials/foo.tgz')).toBe(true);
    expect(
      isLegacyTrialSpec(pathToFileURL(path.join(root, '.devkit/trials/foo.tgz')).href),
    ).toBe(true);
    expect(isLegacyTrialSpec('file:./.devkit/trials-evil/foo.tgz')).toBe(false);
    await mkdir(path.join(root, '.devkit/trials'), { recursive: true });
    await mkdir(path.join(root, '.devkit/dev-tarballs'), { recursive: true });
    await mkdir(path.join(root, 'packages/web'), { recursive: true });
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    const devTgz = `.devkit/dev-tarballs/stitchdevkit-dev-${'d'.repeat(12)}.tgz`;
    await writeFile(path.join(root, devTgz), 'tgz');
    await writeFile(
      path.join(root, '.devkit/dev-delivery-restore.json'),
      JSON.stringify({
        schema: 'consumer-dev-delivery-backup/v1',
        buildHash: 'd'.repeat(64),
        packageJson: JSON.stringify({
          name: 'repo',
          devDependencies: { stitchdevkit: '0.313.2' },
        }),
      }),
    );
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'repo',
          private: true,
          workspaces: ['packages/*'],
          catalogs: { 'devkit-trial': {} },
          resolutions: { 'some-pkg': 'file:../../.devkit/trials/some-pkg.tgz' },
          devDependencies: { stitchdevkit: `file:${devTgz}` },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, 'packages/web/package.json'),
      JSON.stringify({ name: '@repo/web', devDependencies: { stitchdevkit: '0.313.2' } }),
    );
    /* Override-only standalone root (does NOT declare stitchdevkit in dependencies). */
    await writeFile(
      path.join(root, 'scripts/release/package.json'),
      `${JSON.stringify(
        {
          name: 'repo-release',
          private: true,
          overrides: { stitchdevkit: `file:../../${devTgz}` },
        },
        null,
        2,
      )}\n`,
    );

    const findings = await inspectLegacyConsumerForms(root);
    expect(findings.some((f) => f.location === '.devkit/trials')).toBe(true);
    expect(findings.some((f) => f.location.includes('catalogs.devkit-trial'))).toBe(true);
    expect(findings.some((f) => f.location.includes('resolutions.some-pkg'))).toBe(true);
    expect(findings.some((f) => f.kind === 'dev-delivery')).toBe(true);

    const githubSource: GithubReleasesNodeUpdateSource = {
      kind: 'github-releases',
      repository: 'example/devkit',
    };
    const plan = await buildNpmUpdatePlan(
      openConsumerUpdateRun({
        request: { root, check: false },
        readGithubHead: async () => ({
          version: '0.319.0',
          tagName: 'v0.319.0',
          archiveName: 'stitchdevkit-0.319.0.tgz',
          archiveUrl: new URL('https://example.invalid/stitchdevkit-0.319.0.tgz'),
          archiveSha256: 'e'.repeat(64),
          archiveBytes: 128,
          metadataBytes: 64,
          repository: 'example/devkit',
        }),
      }),
      githubSource,
    );
    expect(plan.mode).toBe('migrate-file-only');
    expect(plan.installedVersion).toBe('0.313.2');
    expect(plan.cleanupLegacyDevkit).toBe(true);
    /* Override-only standalone root is included in manifestUpdates and installRoots with overrides stripped. */
    const relUpdate = plan.manifestUpdates.find(
      (u) => u.relative === 'scripts/release/package.json',
    );
    expect(relUpdate).toBeDefined();
    expect(JSON.parse(relUpdate?.nextContent ?? '{}').overrides).toBeUndefined();
    expect(plan.installRoots).toContain(path.join(root, 'scripts/release'));
    /* Empty/non-object catalogs.devkit-trial was pruned during DevKit migration plan. */
    const rootUpdate = plan.manifestUpdates.find((u) => u.relative === 'package.json');
    expect(JSON.parse(rootUpdate?.nextContent ?? '{}').catalogs).toBeUndefined();

    /* Retiring top-level legacy resolutions.some-pkg actually strips it and clears the finding. */
    await retirePackagePreview({
      consumerRoot: root,
      name: 'some-pkg',
      confirm: true,
      install: noInstall,
    });
    expect(
      JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).resolutions,
    ).toBeUndefined();
    expect(
      (await inspectLegacyConsumerForms(root)).some((f) => f.packageName === 'some-pkg'),
    ).toBe(false);
  });

  test('removes empty git exclude fence, handles nested dev-tarballs and worktrees, and rejects symlinked legacy dirs without reading them', async () => {
    const work = await tempRoot('legacy-exclude-symlink-');
    const outside = path.join(work, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'secret-pkg-0123456789ab.tgz'), 'secret');
    const repo = path.join(work, 'repo');
    const relDir = path.join(repo, 'scripts/release');
    await mkdir(path.join(relDir, '.devkit/dev-tarballs'), { recursive: true });
    await writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({
        name: 'repo',
        private: true,
        devDependencies: { stitchdevkit: '0.319.0' },
      }),
    );
    await writeFile(
      path.join(relDir, 'package.json'),
      JSON.stringify({ name: 'rel', private: true }),
    );
    await writeFile(path.join(relDir, '.devkit/dev-delivery-restore.json'), '{}');
    initGit(repo);
    const excludeFile = path.join(repo, '.git/info/exclude');
    await writeFile(
      excludeFile,
      [
        '# keep',
        '# stitchdevkit-dev-delivery:start',
        '/scripts/release/.devkit/dev-delivery-restore.json',
        '/scripts/release/.devkit/dev-tarballs/',
        '# stitchdevkit-dev-delivery:end',
        '',
      ].join('\n'),
    );
    /* Add a git worktree whose git-path info/exclude points back to main .git/info/exclude. */
    const wt = path.join(work, 'wt');
    expect(
      (await runProcess(['git', 'worktree', 'add', '-q', wt, '-b', 'wt-branch'], repo))
        .exitCode,
    ).toBe(0);
    await mkdir(path.join(wt, '.devkit/trials'), { recursive: true });
    await writeFile(path.join(wt, '.devkit/trials/demo-0123456789ab.tgz'), 'x');
    await writeFile(
      excludeFile,
      `${(await readFile(excludeFile, 'utf8')).replace('# stitchdevkit-dev-delivery:end', '/.devkit/trials/\n# stitchdevkit-dev-delivery:end')}`,
    );

    await retirePackagePreview({
      consumerRoot: repo,
      name: 'stitchdevkit',
      confirm: true,
      install: noInstall,
    });
    expect(await lstatOrNull(path.join(relDir, '.devkit/dev-tarballs'))).toBeNull();
    expect(
      await lstatOrNull(path.join(relDir, '.devkit/dev-delivery-restore.json')),
    ).toBeNull();
    expect(await readFile(excludeFile, 'utf8')).toContain('/.devkit/trials/');
    expect(await readFile(excludeFile, 'utf8')).not.toContain('/scripts/release/');

    await retirePackagePreview({
      consumerRoot: wt,
      name: 'demo',
      confirm: true,
      install: noInstall,
    });
    expect(await lstatOrNull(path.join(wt, '.devkit/trials'))).toBeNull();
    /* Removing the final entry removes the entire fenced block while keeping # keep. */
    const finalExclude = await readFile(excludeFile, 'utf8');
    expect(finalExclude).not.toContain('stitchdevkit-dev-delivery');
    expect(finalExclude).toContain('# keep');

    /* Symlinked .devkit/trials must not leak target filenames and must refuse cleanup fail-closed. */
    await mkdir(path.join(repo, '.devkit'), { recursive: true });
    await symlink(outside, path.join(repo, '.devkit/trials'));
    const symlinkFindings = await inspectLegacyConsumerForms(repo);
    expect(symlinkFindings).toHaveLength(1);
    expect(symlinkFindings[0]?.migrationCommand).toBe('rm -f .devkit/trials');
    expect(JSON.stringify(symlinkFindings)).not.toContain('secret-pkg');
    await expect(
      retirePackagePreview({
        consumerRoot: repo,
        name: 'stitchdevkit',
        confirm: true,
        install: noInstall,
      }),
    ).rejects.toThrow('package-preview-absent');
    await writeFile(path.join(repo, '.devkit/dev-delivery-restore.json'), '{}');
    await expect(
      retirePackagePreview({
        consumerRoot: repo,
        name: 'stitchdevkit',
        confirm: true,
        install: noInstall,
      }),
    ).rejects.toThrow('package-preview-unsafe-path');
  });
});
