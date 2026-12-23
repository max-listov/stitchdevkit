import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';
import { evaluateQuality } from '../src/verdict.ts';

const tempRoot = temporaryRoots();

function git(root: string, ...args: string[]): void {
  requireProcessSync(['git', ...args], root);
}

describe('non-utc-release-version-zone semantic rule', () => {
  test('flags regional timeZone in calendar versionStrategy and secondary release-day literals with exact line numbers', async () => {
    const root = await tempRoot('devkit-utc-zone-positive-');
    const configFile = path.join(root, 'scripts/release/project-config.ts');
    const indirectConfigFile = path.join(root, 'scripts/release/indirect-config.ts');
    const releaseDayFile = path.join(root, 'packages/desktop/scripts/release-day.ts');
    const directFormatterFile = path.join(
      root,
      'packages/desktop/scripts/version-date.ts',
    );
    const helperFile = path.join(root, 'packages/app/src/helpers.ts');
    await mkdir(path.dirname(configFile), { recursive: true });
    await mkdir(path.dirname(releaseDayFile), { recursive: true });
    await mkdir(path.dirname(helperFile), { recursive: true });

    await writeFile(
      configFile,
      [
        'export const declaration = {',
        '  productRelease: {',
        '    unit: {',
        "      id: 'app',",
        "      versionStrategy: { kind: 'calendar', timeZone: 'Asia/Bangkok' },",
        '    },',
        '  },',
        '};',
        '',
      ].join('\n'),
    );

    await writeFile(
      indirectConfigFile,
      [
        "const ZONE = 'Asia/Kuala_Lumpur' as const;",
        'export const strategy = {',
        "  kind: 'calendar',",
        '  timeZone: ZONE,',
        '} as const;',
        '',
      ].join('\n'),
    );

    await writeFile(
      releaseDayFile,
      [
        '/**',
        ' * Release day helper duplicating the version zone outside the release engine.',
        ' */',
        "export const RELEASE_TIME_ZONE = 'Asia/Bangkok';",
        '',
        'export function releaseDay(now: Date = new Date()): string {',
        "  return new Intl.DateTimeFormat('en-CA', {",
        '    timeZone: RELEASE_TIME_ZONE,',
        "    year: 'numeric',",
        "    month: '2-digit',",
        "    day: '2-digit',",
        '  }).format(now);',
        '}',
        '',
      ].join('\n'),
    );

    await writeFile(
      directFormatterFile,
      [
        'export function todayVersionDate(now: Date): string {',
        "  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yerevan' }).format(now);",
        '}',
        '',
      ].join('\n'),
    );

    await writeFile(
      helperFile,
      [
        'export function formatReleaseDate(now: Date): string {',
        "  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });",
        '}',
        'export function planNext(planCalendarVersion: (input: { timeZone?: string }) => string) {',
        "  return planCalendarVersion({ timeZone: 'Asia/Bangkok' });",
        '}',
        '',
      ].join('\n'),
    );

    const findings = findSemanticFindings([
      configFile,
      indirectConfigFile,
      releaseDayFile,
      directFormatterFile,
      helperFile,
    ]).filter((finding) => finding.rule === 'non-utc-release-version-zone');

    expect(findings.every((finding) => finding.severity === 'error')).toBeTrue();
    expect(
      findings.map((finding) => ({
        file: path.relative(root, finding.file),
        line: finding.line,
      })),
    ).toEqual([
      { file: 'scripts/release/project-config.ts', line: 5 },
      { file: 'scripts/release/indirect-config.ts', line: 4 },
      /* Single finding on RELEASE_TIME_ZONE without double-reporting its Intl usage below. */
      { file: 'packages/desktop/scripts/release-day.ts', line: 4 },
      { file: 'packages/desktop/scripts/version-date.ts', line: 2 },
      { file: 'packages/app/src/helpers.ts', line: 2 },
      { file: 'packages/app/src/helpers.ts', line: 5 },
    ]);
  });

  test('passes UTC strategies, ordinary business time zones, owner-zone readers, and test/declaration files', async () => {
    const root = await tempRoot('devkit-utc-zone-negative-');
    const files = {
      'scripts/release/project-config.ts': [
        'export const explicitUtc = {',
        "  versionStrategy: { kind: 'calendar', timeZone: 'UTC' },",
        '};',
        'export const defaultUtc = {',
        "  versionStrategy: { kind: 'calendar' },",
        '};',
        '',
      ].join('\n'),
      'packages/desktop/scripts/release-day.ts': [
        "export const RELEASE_TIME_ZONE = 'UTC';",
        'export function releaseDay(now: Date): string {',
        "  return new Intl.DateTimeFormat('en-CA', { timeZone: RELEASE_TIME_ZONE }).format(now);",
        '}',
        '',
      ].join('\n'),
      'packages/backend/src/services/search-monitor/dates.ts': [
        "const REPORT_ZONE = 'America/Los_Angeles';",
        'export function reportingDate(now: Date): string {',
        "  return new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_ZONE }).format(now);",
        '}',
        '',
      ].join('\n'),
      'scripts/lib/owner-time-zone.ts': [
        "export const FALLBACK_DISPLAY_ZONE = 'Europe/Berlin';",
        'export function formatHumanTime(now: Date, timeZone: string): string {',
        "  return new Intl.DateTimeFormat('en-GB', { timeZone }).format(now);",
        '}',
        '',
      ].join('\n'),
      'packages/app/test/fixtures/calendar.ts':
        "export const strategy = { kind: 'calendar', timeZone: 'Asia/Bangkok' };\n",
      'packages/app/tests/release-fixture.ts':
        "export const RELEASE_TIME_ZONE = 'Asia/Bangkok';\n",
      'packages/app/src/release.test.ts':
        "export const strategy = { kind: 'calendar', timeZone: 'Asia/Bangkok' };\n",
      'packages/app/src/types.d.ts':
        "export declare const RELEASE_TIME_ZONE: 'Asia/Bangkok';\n",
    };

    const paths: string[] = [];
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(root, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
      paths.push(target);
    }

    const findings = findSemanticFindings(paths).filter(
      (finding) => finding.rule === 'non-utc-release-version-zone',
    );
    expect(findings).toEqual([]);
  });

  test('evaluateQuality catches non-UTC calendar strategy in scripts/release even when rules.scan.roots only lists src', async () => {
    const root = await tempRoot('devkit-utc-zone-verdict-');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(path.join(root, 'src/index.ts'), 'console.log(true);\n');
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      [
        'export const declaration = {',
        "  versionStrategy: { kind: 'calendar', timeZone: 'Asia/Bangkok' },",
        '};',
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, '.passport.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: { repositoryId: 'owner/fixture' },
          rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
        },
        null,
        2,
      )}\n`,
    );
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.email', 'quality-test@example.invalid');
    git(root, 'config', 'user.name', 'Quality Test');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'fixture');

    const red = await evaluateQuality({ root });
    expect(red.blockingFindings).toEqual([
      expect.objectContaining({
        rule: 'non-utc-release-version-zone',
        severity: 'error',
        file: 'scripts/release/project-config.ts',
        line: 2,
      }),
    ]);

    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      "export const declaration = { versionStrategy: { kind: 'calendar' } };\n",
    );
    const green = await evaluateQuality({ root });
    expect(green.blockingFindings).toEqual([]);
  });
});
