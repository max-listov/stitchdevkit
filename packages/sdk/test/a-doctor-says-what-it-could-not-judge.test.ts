import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import type { LoadedReleaseContext } from '../src/accountability/inspect.ts';
import { attestationCheck, layoutChecks } from '../src/doctor-layout-checks.ts';
import {
  catalogRowDetail,
  missingDeclarationDetail,
} from '../src/doctor-operational-checks.ts';

const tempRoot = temporaryRoots();

describe('a project declaration check', () => {
  test('a module that loaded and lacks the declaration says it is missing', () => {
    expect(missingDeclarationDetail('runtime manifest declaration', true)).toBe(
      'runtime manifest declaration is missing from scripts/release/project-config.ts',
    );
  });

  test('a module that did not load says nothing could be checked, not that the declaration is missing', () => {
    const detail = missingDeclarationDetail('runtime manifest declaration', false);
    expect(detail).toContain('cannot be checked');
    expect(detail).not.toContain('is missing');
  });
});

describe('a node catalog check', () => {
  const cause = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });

  test('a catalog that cannot be read is named with its reason', () => {
    expect(
      catalogRowDetail({ read: { status: 'unavailable', cause }, valid: false }),
    ).toBe('the node catalog cannot be read (EACCES: permission denied)');
  });

  test('a catalog that was read and is not a catalog is not "no row"', () => {
    expect(
      catalogRowDetail({ read: { status: 'ok', value: '{' }, valid: false }),
    ).toContain('not a valid catalog');
  });

  test('a catalog that is absent, or valid and without the deployment, has no row', () => {
    expect(catalogRowDetail({ read: { status: 'absent' }, valid: false })).toBe(
      'active deployment has no node catalog row',
    );
    expect(catalogRowDetail({ read: { status: 'ok', value: '{}' }, valid: true })).toBe(
      'active deployment has no node catalog row',
    );
  });
});

describe('release boundary classification in layoutChecks', () => {
  const minimalLoaded = (root: string, packageFiles: string[]): LoadedReleaseContext => ({
    root,
    mode: 'npm',
    receiptPath: path.join(root, '.devkit/dependencies.json'),
    receipt: null,
    release: null,
    releaseError: null,
    dependencies: [
      {
        source: 'npm',
        name: 'stitchdevkit',
        version: '0.310.0',
        integrity: null,
        packageFiles,
      },
    ],
  });

  test('ignores unrelated nested template install roots in a library monorepo without a DevKit release boundary', async () => {
    const root = await tempRoot('doctor-layout-library-monorepo-');
    const templateDir = path.join(root, 'packages/starter/template');
    await mkdir(templateDir, { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'example-toolkit',
        private: true,
        workspaces: ['packages/*'],
        scripts: { check: 'true', test: 'true', 'release:check': 'bun run verify:lib' },
      }),
    );
    await writeFile(
      path.join(templateDir, 'package.json'),
      JSON.stringify({ name: 'starter-template', private: true }),
    );

    const checks = await layoutChecks({
      root,
      installRoots: [root, templateDir],
      rootScripts: {
        check: 'true',
        test: 'true',
        'release:check': 'bun run verify:lib',
      },
      loaded: minimalLoaded(root, [
        'package.json',
        'packages/starter/template/package.json',
      ]),
      currentVersion: '0.310.0',
    });
    expect(checks).toEqual([]);
  });

  test('still inspects real scripts/release and declared releaseModule boundaries even when nested templates also exist', async () => {
    const root = await tempRoot('doctor-layout-real-release-boundary-');
    const templateDir = path.join(root, 'packages/starter/template');
    const releaseDir = path.join(root, 'scripts/release');
    await mkdir(templateDir, { recursive: true });
    await mkdir(releaseDir, { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'example-app',
        private: true,
        scripts: { 'release:prepare': 'cd scripts/release && bun install' },
      }),
    );
    await writeFile(
      path.join(templateDir, 'package.json'),
      JSON.stringify({ name: 'starter-template', private: true }),
    );
    await writeFile(
      path.join(releaseDir, 'package.json'),
      JSON.stringify({ name: 'example-app-release', private: true }),
    );

    const releaseChecks = await layoutChecks({
      root,
      installRoots: [root, templateDir, releaseDir],
      rootScripts: { 'release:prepare': 'cd scripts/release && bun install' },
      loaded: minimalLoaded(root, [
        'package.json',
        'packages/starter/template/package.json',
        'scripts/release/package.json',
      ]),
      currentVersion: '0.310.0',
    });
    expect(releaseChecks).toContainEqual(
      expect.objectContaining({
        id: 'layout-release-engine-partial',
        status: 'failed',
        blocking: true,
      }),
    );
    expect(releaseChecks).toContainEqual(
      expect.objectContaining({
        id: 'layout-canonical-scripts',
        status: 'failed',
      }),
    );

    // Custom declared stitchdevkit.releaseModule inside a dedicated install boundary is also inspected.
    const customRoot = await tempRoot('doctor-layout-custom-module-');
    const customBoundary = path.join(customRoot, 'deploy');
    await mkdir(path.join(customBoundary, 'config'), { recursive: true });
    await writeFile(
      path.join(customRoot, 'package.json'),
      JSON.stringify({
        name: 'custom-release-app',
        private: true,
        stitchdevkit: { releaseModule: 'deploy/config/release.ts' },
      }),
    );
    await writeFile(
      path.join(customBoundary, 'package.json'),
      JSON.stringify({ name: 'custom-deploy', private: true }),
    );
    await writeFile(
      path.join(customBoundary, 'config/release.ts'),
      'export const releaseProject = {};\n',
    );
    const customChecks = await layoutChecks({
      root: customRoot,
      installRoots: [customRoot, customBoundary],
      rootScripts: { 'release:prepare': 'cd deploy && bun install' },
      loaded: minimalLoaded(customRoot, ['package.json', 'deploy/package.json']),
      currentVersion: '0.310.0',
    });
    expect(customChecks).toContainEqual(
      expect.objectContaining({
        id: 'layout-release-engine-partial',
        status: 'failed',
        blocking: true,
      }),
    );
  });
});

describe('attestationCheck', () => {
  const initRepo = async (root: string): Promise<void> => {
    await requireProcess(['git', 'init'], root);
    await requireProcess(['git', 'config', 'user.email', 'test@example.com'], root);
    await requireProcess(['git', 'config', 'user.name', 'Test'], root);
  };

  test('reports cannot judge outside a Git work tree', async () => {
    const root = await tempRoot('doctor-attestation-non-git-');
    const attestationPath = path.join(root, '.devkit/gates.json');
    const result = await attestationCheck(root, attestationPath);
    expect(result).toEqual({
      id: 'attestation-untracked',
      status: 'failed',
      blocking: true,
      detail: `cannot judge .devkit/gates.json: ${root} is not a Git work tree`,
    });
  });

  test('handles unborn HEAD cleanly for untracked and staged attestations', async () => {
    const root = await tempRoot('doctor-attestation-unborn-');
    await initRepo(root);
    const attestationPath = path.join(root, '.devkit/gates.json');
    await mkdir(path.dirname(attestationPath), { recursive: true });
    await writeFile(attestationPath, '{}\n');

    const untracked = await attestationCheck(root, attestationPath);
    expect(untracked).toEqual({
      id: 'attestation-untracked',
      status: 'passed',
      blocking: true,
      detail: '.devkit/gates.json is machine-local',
    });

    await requireProcess(['git', 'add', '-f', '.devkit/gates.json'], root);
    const staged = await attestationCheck(root, attestationPath);
    expect(staged.status).toBe('failed');
    expect(staged.detail).toBe(
      ".devkit/gates.json is tracked: run git rm --cached '.devkit/gates.json' and ignore it",
    );
  });

  test('distinguishes tracked in index, removed from index but still in HEAD, and committed removal', async () => {
    const root = await tempRoot('doctor-attestation-states-');
    await initRepo(root);
    const attestationPath = path.join(root, '.devkit/gates.json');
    await mkdir(path.dirname(attestationPath), { recursive: true });
    await writeFile(path.join(root, 'README.md'), '# test\n');
    await writeFile(attestationPath, '{}\n');
    await requireProcess(['git', 'add', 'README.md', '.devkit/gates.json'], root);
    await requireProcess(['git', 'commit', '-m', 'track attestation'], root);

    const inIndex = await attestationCheck(root, attestationPath);
    expect(inIndex).toEqual({
      id: 'attestation-untracked',
      status: 'failed',
      blocking: true,
      detail:
        ".devkit/gates.json is tracked: run git rm --cached '.devkit/gates.json' and ignore it",
    });

    await requireProcess(['git', 'rm', '--cached', '.devkit/gates.json'], root);
    const headOnly = await attestationCheck(root, attestationPath);
    expect(headOnly).toEqual({
      id: 'attestation-untracked',
      status: 'failed',
      blocking: true,
      detail:
        '.devkit/gates.json is already removed from the index but still in HEAD: commit the removal',
    });
    expect(headOnly.detail).not.toContain('git rm --cached');

    await requireProcess(['git', 'commit', '-m', 'remove attestation'], root);
    const removed = await attestationCheck(root, attestationPath);
    expect(removed).toEqual({
      id: 'attestation-untracked',
      status: 'passed',
      blocking: true,
      detail: '.devkit/gates.json is machine-local',
    });
  });
});
