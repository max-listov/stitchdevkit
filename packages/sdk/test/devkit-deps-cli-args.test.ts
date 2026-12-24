import { describe, expect, test } from 'bun:test';
import {
  DEPS_USAGE,
  DepsCliUsageError,
  formatUpgradeReport,
  parseDepsCliArgs,
} from '../src/deps/cli-args.ts';
import type { UpgradeDependenciesResult } from '../src/deps/upgrade.ts';

describe('parseDepsCliArgs', () => {
  test('recognizes help forms', () => {
    expect(parseDepsCliArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseDepsCliArgs(['-h'])).toEqual({ kind: 'help' });
    expect(parseDepsCliArgs(['help'])).toEqual({ kind: 'help' });
    expect(parseDepsCliArgs(['upgrade', '--help'])).toEqual({ kind: 'help' });
    expect(parseDepsCliArgs(['upgrade', '-h'])).toEqual({ kind: 'help' });
    expect(DEPS_USAGE).toContain('devkit deps upgrade');
  });

  test('parses upgrade flags and cwd forms', () => {
    expect(parseDepsCliArgs(['upgrade'])).toEqual({
      kind: 'upgrade',
      cwd: '.',
      dryRun: false,
      json: false,
    });
    expect(
      parseDepsCliArgs(['upgrade', '--dry-run', '--json', '--cwd', 'workspace/work']),
    ).toEqual({
      kind: 'upgrade',
      cwd: 'workspace/work',
      dryRun: true,
      json: true,
    });
    expect(parseDepsCliArgs(['upgrade', '--cwd=workspace/other'])).toEqual({
      kind: 'upgrade',
      cwd: 'workspace/other',
      dryRun: false,
      json: false,
    });
    expect(
      parseDepsCliArgs([
        'upgrade',
        '--github-api-base',
        'https://api.example.com',
        '--json',
      ]),
    ).toEqual({
      kind: 'upgrade',
      cwd: '.',
      dryRun: false,
      json: true,
      githubApiBaseUrl: 'https://api.example.com',
    });
    expect(
      parseDepsCliArgs(['upgrade', '--github-api-base=http://127.0.0.1:4000']),
    ).toEqual({
      kind: 'upgrade',
      cwd: '.',
      dryRun: false,
      json: false,
      githubApiBaseUrl: 'http://127.0.0.1:4000',
    });
  });

  test('refuses missing/unknown subcommands, bad --cwd values and unknown flags', () => {
    expect(() => parseDepsCliArgs([])).toThrow(DepsCliUsageError);
    expect(() => parseDepsCliArgs(['check'])).toThrow('Unknown subcommand: check');
    expect(() => parseDepsCliArgs(['upgrade', '--cwd'])).toThrow(
      '--cwd requires a directory path',
    );
    expect(() => parseDepsCliArgs(['upgrade', '--cwd', '--json'])).toThrow(
      '--cwd requires a directory path',
    );
    expect(() => parseDepsCliArgs(['upgrade', '--cwd='])).toThrow(
      '--cwd requires a directory path',
    );
    expect(() => parseDepsCliArgs(['upgrade', '--github-api-base'])).toThrow(
      '--github-api-base requires a URL',
    );
    expect(() => parseDepsCliArgs(['upgrade', '--github-api-base', '--json'])).toThrow(
      '--github-api-base requires a URL',
    );
    expect(() => parseDepsCliArgs(['upgrade', '--github-api-base='])).toThrow(
      '--github-api-base requires a URL',
    );
    expect(() => parseDepsCliArgs(['upgrade', '--bogus'])).toThrow(
      'Unknown argument: --bogus',
    );
  });
});

describe('formatUpgradeReport', () => {
  const baseResult: UpgradeDependenciesResult = {
    status: 'ok',
    root: 'workspace/repo',
    dryRun: false,
    installRoots: ['.'],
    hasWorkspaces: true,
    manifestsScanned: 2,
    manifestsUpdated: ['package.json'],
    changes: [
      {
        relativeManifestPath: 'package.json',
        workspaceRelDir: null,
        section: 'dependencies',
        packageName: 'zod',
        from: '^3.23.0',
        to: '^4.0.0',
        kind: 'upgraded',
      },
      {
        relativeManifestPath: 'packages/app/package.json',
        workspaceRelDir: 'packages/app',
        section: 'devDependencies',
        packageName: 'react',
        from: '^18.2.0',
        to: '18.3.1',
        kind: 'pinned',
        reason: 'Wait for upstream compatibility',
      },
      {
        relativeManifestPath: 'package.json',
        workspaceRelDir: null,
        section: 'dependencies',
        packageName: 'example-lib',
        from: 'file:./vendor/example-lib-1.0.0.tgz',
        to: 'file:./vendor/example-lib-2.0.0.tgz',
        kind: 'tarball',
        current: '1.0.0',
        target: '2.0.0',
      },
    ],
    tarballs: [
      {
        packageName: 'example-lib',
        repository: 'example/lib',
        tagName: 'v2.0.0',
        version: '2.0.0',
        assetName: 'example-lib-2.0.0.tgz',
        sha256: 'a'.repeat(64),
        archivePaths: ['vendor/example-lib-2.0.0.tgz'],
        replacedArchivePaths: ['vendor/example-lib-1.0.0.tgz'],
      },
    ],
    pinned: [
      {
        relativeManifestPath: 'packages/app/package.json',
        workspaceRelDir: 'packages/app',
        section: 'devDependencies',
        packageName: 'react',
        currentSpec: '18.3.1',
        pinnedRange: '18.3.1',
        pinKey: 'react',
        reason: 'Wait for upstream compatibility',
        changed: true,
      },
      {
        relativeManifestPath: 'package.json',
        workspaceRelDir: null,
        section: 'dependencies',
        packageName: 'next',
        currentSpec: '15.2.0',
        pinnedRange: '15.2.0',
        pinKey: 'next',
        reason: 'Locked to minor',
        changed: false,
      },
    ],
    skipped: [
      {
        relativeManifestPath: 'package.json',
        section: 'peerDependencies',
        packageName: 'react',
        spec: '^18.0.0',
        reason: 'peerDependencies are the range this package promises its consumers',
      },
    ],
    held: [],
    configNotRead: [{ file: '/home/example-user/.npmrc', reason: 'EACCES' }],
    outdatedExempted: [
      {
        row: {
          packageName: 'next',
          registryName: 'next',
          section: 'dependencies',
          workspace: 'apps/web',
          current: '15.2.0',
          update: '15.2.0',
          latest: '16.0.0',
          latestHeldByReleaseAge: false,
        },
        reason: 'Pinned in passport',
      },
    ],
    remainingUnpinnedStable: [],
    secondCopies: [
      {
        installRoot: '.',
        packageName: 'kit',
        version: '0.2.1',
        under: 'tool',
        otherVersion: '0.2.0',
        asks: '0.2.0',
      },
    ],
  };

  test('formats clean upgrade, dry-run and remaining unpinned stable reports', () => {
    const clean = formatUpgradeReport(baseResult);
    expect(clean).toContain(
      'devkit deps upgrade: scanned 2 manifest(s), 3 change(s), 2 pinned',
    );
    expect(clean).toContain('bump package.json [dependencies] zod: ^3.23.0 -> ^4.0.0');
    expect(clean).toContain(
      'pin packages/app/package.json [devDependencies] react: ^18.2.0 -> 18.3.1 (Wait for upstream compatibility)',
    );
    expect(clean).toContain(
      'tarball package.json [dependencies] example-lib: file:./vendor/example-lib-1.0.0.tgz -> file:./vendor/example-lib-2.0.0.tgz (1.0.0 -> 2.0.0)',
    );
    expect(clean).toContain(
      'archive example-lib (example/lib v2.0.0, sha256 aaaaaaaaaaaa): wrote vendor/example-lib-2.0.0.tgz, removed vendor/example-lib-1.0.0.tgz',
    );
    expect(clean).toContain(
      'kept package.json [dependencies] next@15.2.0 (next: Locked to minor)',
    );
    expect(clean).toContain(
      'exempt next [apps/web] (15.2.0 -> 16.0.0): Pinned in passport',
    );
    expect(clean).toContain(
      '1 manifest(s) updated; 0 unpinned stable updates remaining.',
    );
    expect(clean).toContain(
      'skip package.json [peerDependencies] react@^18.0.0: peerDependencies are the range this package promises its consumers',
    );
    expect(clean).toContain(
      'second copy kit: the project has 0.2.1, and tool brings 0.2.0, which asks for 0.2.0; one copy needs a release of tool that takes 0.2.1',
    );
    expect(clean).toContain(
      'config not read /home/example-user/.npmrc (EACCES): passed over, as bun install passes it over',
    );

    const dry = formatUpgradeReport({
      ...baseResult,
      dryRun: true,
      manifestsUpdated: [],
    });
    expect(dry).toContain('devkit deps dry-run:');
    expect(dry).toContain(
      'archive example-lib (example/lib v2.0.0, sha256 aaaaaaaaaaaa): plan vendor/example-lib-2.0.0.tgz, replace vendor/example-lib-1.0.0.tgz',
    );
    expect(dry).toContain('Dry run complete');

    const failed = formatUpgradeReport({
      ...baseResult,
      status: 'outdated-remaining',
      remainingUnpinnedStable: [
        {
          packageName: 'typescript',
          registryName: 'typescript',
          section: 'dev',
          workspace: null,
          current: '5.7.0',
          update: '5.8.0',
          latest: '5.8.0',
          latestHeldByReleaseAge: false,
        },
      ],
    });
    expect(failed).toContain('Remaining unpinned stable updates (1):');
    expect(failed).toContain('typescript (dev): current 5.7.0, latest 5.8.0');
  });
});
