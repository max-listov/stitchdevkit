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
    expect(DEPS_USAGE).toContain('devkit-deps upgrade');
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
    skipped: [],
    outdatedExempted: [
      {
        row: {
          packageName: 'next',
          section: 'dependencies',
          workspace: 'apps/web',
          current: '15.2.0',
          update: '15.2.0',
          latest: '16.0.0',
        },
        reason: 'Pinned in passport',
      },
    ],
    remainingUnpinnedStable: [],
  };

  test('formats clean upgrade, dry-run and remaining unpinned stable reports', () => {
    const clean = formatUpgradeReport(baseResult);
    expect(clean).toContain(
      'devkit-deps upgrade: scanned 2 manifest(s), 2 change(s), 2 pinned',
    );
    expect(clean).toContain('bump package.json [dependencies] zod: ^3.23.0 -> ^4.0.0');
    expect(clean).toContain(
      'pin packages/app/package.json [devDependencies] react: ^18.2.0 -> 18.3.1 (Wait for upstream compatibility)',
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

    const dry = formatUpgradeReport({
      ...baseResult,
      dryRun: true,
      manifestsUpdated: [],
    });
    expect(dry).toContain('devkit-deps dry-run:');
    expect(dry).toContain('Dry run complete');

    const failed = formatUpgradeReport({
      ...baseResult,
      status: 'outdated-remaining',
      remainingUnpinnedStable: [
        {
          packageName: 'typescript',
          section: 'dev',
          workspace: null,
          current: '5.7.0',
          update: '5.8.0',
          latest: '5.8.0',
        },
      ],
    });
    expect(failed).toContain('Remaining unpinned stable updates (1):');
    expect(failed).toContain('typescript (dev): current 5.7.0, latest 5.8.0');
  });
});
