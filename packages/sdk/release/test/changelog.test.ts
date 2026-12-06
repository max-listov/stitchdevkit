import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ChangelogReadError } from '../src/changelog/changelog-error.ts';
import { readChangelogSections } from '../src/release/changelog.ts';
import type { ChangelogIssue, ReleaseTasks } from '../src/release/changelog-contract.ts';
import { ChangelogSectionSchema } from '../src/release/changelog-contract.ts';
import {
  CHANGELOG_SUMMARY_MAX_CHARS,
  extractChangelogSummary,
  validateChangelogSummary,
} from '../src/release/changelog-summary.ts';

const temporaryRoot = temporaryRoots();
const packageRoot = path.resolve(import.meta.dir, '..');
const empty = { coverage: 'complete', delivered: [], created: null };
const block = (value: unknown) => `\`\`\`release-tasks\n${stringify(value)}\`\`\``;
const section = (value: unknown) => `## 1.2.3 — 2026-10-07\nNotes\n${block(value)}`;

function issues(text: string): readonly ChangelogIssue[] {
  try {
    readChangelogSections(text);
  } catch (error) {
    if (error instanceof ChangelogReadError) return error.issues;
    throw error;
  }
  throw new Error('Expected a changelog refusal');
}

describe('source changelog content', () => {
  test('historical, bracketed and Unreleased headings preserve notes and absent declarations', () => {
    const markdown = [
      '# Changelog',
      '## [Unreleased]',
      'Future notes',
      '````markdown',
      '## [9.9.9] - 2026-10-07',
      block(empty),
      '````',
      '## [2.0.0] - 2026-10-07',
      '### Changed',
      'Old notes',
      '## 1.2.3 — 2026-10-06',
      'Older notes',
    ].join('\r\n');
    const result = readChangelogSections(markdown);
    expect(result.map((one) => [one.version, one.date])).toEqual([
      ['Unreleased', null],
      ['2.0.0', '2026-10-07'],
      ['1.2.3', '2026-10-06'],
    ]);
    expect(result[0]?.notes).toContain('## [9.9.9]');
    expect(result.every((one) => !Object.hasOwn(one, 'releaseTasks'))).toBeTrue();
    expect(ChangelogSectionSchema.array().safeParse(result).success).toBeTrue();
    expect(readChangelogSections('Intro only')).toEqual([]);
    expect(readChangelogSections('## Unreleased\nNext')[0]?.version).toBe('Unreleased');
  });

  test('delivered and created may overlap; no declaration and explicit empty are different', () => {
    const task = (index: number) => ({
      ref: `task-${index}.md`,
      title: `Change ${index}`,
      href: `https://docs.invalid/tasks/${index}`,
    });
    const metadata: ReleaseTasks = {
      coverage: 'complete',
      delivered: Array.from({ length: 10 }, (_, index) => ({
        ...task(index),
        inclusion: 'completed',
      })),
      created: [...Array.from({ length: 9 }, (_, index) => task(index)), task(10)],
    };
    const result = readChangelogSections(section(metadata))[0];
    expect(
      result?.releaseTasks?.delivered.filter((one) => one.inclusion === 'completed'),
    ).toHaveLength(10);
    expect(
      result?.releaseTasks?.delivered.filter((one) => one.inclusion === 'partial'),
    ).toHaveLength(0);
    expect(result?.releaseTasks?.created).toHaveLength(10);
    expect(result?.notes).toBe('Notes');
    expect(readChangelogSections(section(empty))[0]?.releaseTasks?.created).toBeNull();
    expect(
      readChangelogSections(section({ ...empty, created: [] }))[0]?.releaseTasks?.created,
    ).toEqual([]);
    const partial = {
      ...metadata,
      coverage: 'partial',
      delivered: [{ ...task(0), inclusion: 'partial' }],
    };
    expect(readChangelogSections(section(partial))[0]?.releaseTasks?.coverage).toBe(
      'partial',
    );
  });

  test('invalid values and duplicates name their exact field and Markdown position', () => {
    const repeated = {
      ref: 'one.md',
      title: 'One',
      href: 'https://docs.invalid/one',
      inclusion: 'completed',
    };
    const duplicate = issues(section({ ...empty, delivered: [repeated, repeated] }));
    expect(duplicate[0]?.field).toBe('delivered.1.ref');
    expect(duplicate[0]?.line).toBeGreaterThan(3);
    expect(duplicate[0]?.column).toBeGreaterThan(0);
    expect(duplicate[0]?.version).toBe('1.2.3');
    const unknown = issues(
      '## 1.2.3\n```release-tasks\ncoverage: complete\ndelivered: []\ncreated: []\nextra: true\n```',
    );
    expect(unknown[0]?.field).toBe('extra');
    expect(unknown[0]?.line).toBe(6);
    expect(
      issues(section({ ...empty, created: [repeated, repeated] })).length,
    ).toBeGreaterThan(0);
    for (const invalid of [
      { ...empty, delivered: 'unknown' },
      { ...empty, coverage: 'unknown' },
      { ...empty, unknown: true },
      { ...empty, delivered: [{ ...repeated, href: 'file:///notes' }] },
      { ...empty, delivered: [{ ...repeated, href: 'not-a-url' }] },
      null,
    ])
      expect(issues(section(invalid))[0]?.reason).toBe('invalid-release-tasks');
  });

  test('malformed YAML, repeated mapping keys, multiple documents and unknown tags refuse', () => {
    for (const yaml of [
      'coverage: [',
      'coverage: complete\n---\ncoverage: partial',
      'coverage: !unregistered complete\ndelivered: []\ncreated: []',
    ])
      expect(issues(`## 1.2.3\n\`\`\`release-tasks\n${yaml}\n\`\`\``)[0]?.reason).toBe(
        'invalid-release-tasks-yaml',
      );
    for (const yaml of [
      'coverage: complete\ncoverage: partial\ndelivered: []\ncreated: []',
      'coverage: complete\ndelivered:\n  - ref: a.md\n    ref: b.md\n    title: A\n    href: https://docs.invalid/a\n    inclusion: completed\ncreated: []',
    ]) {
      const result = issues(`## 1.2.3\n\`\`\`release-tasks\n${yaml}\n\`\`\``);
      expect(result[0]?.reason).toBe('duplicate-release-tasks-field');
      expect(result[0]?.line).toBeGreaterThan(3);
    }
  });

  test('sections and metadata are unambiguous, and invalid dates name the new version', () => {
    expect(issues(`${section(empty)}\n${block(empty)}`)[0]?.reason).toBe(
      'duplicate-release-tasks',
    );
    expect(issues('## 1.2.3\nFirst\n## [1.2.3] - 2026-10-07')[0]?.reason).toBe(
      'duplicate-version',
    );
    expect(issues('## Unreleased\nFirst\n## [unreleased]')[0]?.reason).toBe(
      'duplicate-version',
    );
    expect(issues(block(empty))[0]?.reason).toBe('release-tasks-without-heading');
    const bad = issues('## 1.2.3\nOld\n## [2.0.0] - 2026-13-01');
    expect(bad[0]?.reason).toBe('invalid-heading');
    expect(bad[0]?.version).toBe('2.0.0');
    expect(issues('## [1.2.3\nBroken')[0]?.reason).toBe('invalid-heading');
  });

  test('fence boundaries exclude embedded headings and refuse every unclosed fence', () => {
    const result = readChangelogSections(
      '## 1.2.3\n~~~~text\n## 9.9.9\n```\n~~~\n~~~~ data\n~~~~\nAfter',
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.notes).toContain('## 9.9.9');
    expect(result[0]?.notes).toEndWith('After');
    for (const text of [
      '## 1.2.3\n```text\n## 9.9.9',
      '## 1.2.3\n```release-tasks\ncoverage: complete',
    ])
      expect(issues(text)[0]?.reason).toBe('unclosed-fence');
    const indented = '## 1.2.3\n    ```release-tasks\n    coverage: complete\n    ```';
    expect(readChangelogSections(indented)[0]?.releaseTasks).toBeUndefined();
  });

  test('the public browser contract bundles without pulling in YAML or runtime APIs', async () => {
    const root = await temporaryRoot('changelog-browser-');
    const output = path.join(root, 'contract.js');
    await requireProcess(
      [
        process.execPath,
        'build',
        path.join(packageRoot, 'src/release/changelog-contract.ts'),
        '--target',
        'browser',
        '--outfile',
        output,
      ],
      packageRoot,
    );
    const text = await readFile(output, 'utf8');
    expect(text).not.toContain('node_modules/yaml');
    expect(text).not.toContain('Bun.');
    expect(text).toContain('ChangelogSectionSchema');
  });

  test('extractChangelogSummary and validateChangelogSummary accept English and non-Latin plain summaries and reject invalid forms', () => {
    /* Non-Latin summary built from Unicode code points so repository text stays ASCII/English. */
    const localizedSummary = String.fromCodePoint(
      0x0414,
      0x043e,
      0x0431,
      0x0430,
      0x0432,
      0x043b,
      0x0435,
      0x043d,
      0x0430,
      0x0020,
      0x043f,
      0x043e,
      0x0434,
      0x0434,
      0x0435,
      0x0440,
      0x0436,
      0x043a,
      0x0430,
      0x0020,
      0x043a,
      0x043e,
      0x0440,
      0x043e,
      0x0442,
      0x043a,
      0x043e,
      0x0433,
      0x043e,
      0x0020,
      0x0438,
      0x0442,
      0x043e,
      0x0433,
      0x0430,
      0x0020,
      0x0440,
      0x0435,
      0x043b,
      0x0438,
      0x0437,
      0x0430,
      0x002e,
    );
    const parsed = readChangelogSections(
      [
        '## 2.0.0 — 2026-12-05',
        '',
        '```release-tasks',
        'coverage: complete',
        'delivered: []',
        'created: []',
        '```',
        '',
        'Add deterministic release summary validation',
        'across applications and libraries.',
        '',
        '- Enforce summary length and plain-text rules.',
        '',
        '## 1.9.0 — 2026-12-04',
        '',
        localizedSummary,
        '',
        '- Bullet item.',
        '',
        '## 1.8.0 — 2026-12-03',
        '',
        '### Added',
        '- Historical section without summary stays readable.',
      ].join('\n'),
    );
    expect(parsed[0]?.summary).toBe(
      'Add deterministic release summary validation across applications and libraries.',
    );
    expect(parsed[0]?.notes).toContain('Add deterministic release summary validation');
    expect(parsed[0]?.notes).toContain('- Enforce summary length');
    expect(validateChangelogSummary(parsed[0]?.summary)).toEqual({
      status: 'valid',
      text: 'Add deterministic release summary validation across applications and libraries.',
    });
    expect(validateChangelogSummary(parsed[1]?.summary)).toEqual({
      status: 'valid',
      text: localizedSummary,
    });
    expect(parsed[2]?.summary).toBeNull();

    /* Raw section body with release-tasks block before summary works identically. */
    expect(
      extractChangelogSummary(
        '```release-tasks\ncoverage: complete\n```\n\nShip a concise summary before bullets.\n\n- Detail.\n',
      ),
    ).toBe('Ship a concise summary before bullets.');

    /* Negative controls. */
    expect(extractChangelogSummary('### Added\n\n- Item\n')).toBeNull();
    expect(extractChangelogSummary('- Direct bullet list.\n')).toBeNull();
    expect(validateChangelogSummary(null)).toMatchObject({
      status: 'invalid',
      code: 'missing',
    });
    expect(validateChangelogSummary('Too short')).toMatchObject({
      status: 'invalid',
      code: 'too-short',
    });
    expect(
      validateChangelogSummary('a'.repeat(CHANGELOG_SUMMARY_MAX_CHARS + 1)),
    ).toMatchObject({
      status: 'invalid',
      code: 'too-long',
    });
    expect(validateChangelogSummary('Fixes `foo()` in release notes.')).toMatchObject({
      status: 'invalid',
      code: 'contains-backticks',
    });
    expect(
      validateChangelogSummary('See [the docs](https://example.invalid) for details.'),
    ).toMatchObject({
      status: 'invalid',
      code: 'contains-markdown-link',
    });
    expect(
      validateChangelogSummary('Download release at https://example.invalid/v1 now.'),
    ).toMatchObject({
      status: 'invalid',
      code: 'contains-url',
    });
    expect(validateChangelogSummary('TODO')).toMatchObject({
      status: 'invalid',
      code: 'placeholder',
    });
    expect(validateChangelogSummary('Line one\u0007bell sound text.')).toMatchObject({
      status: 'invalid',
      code: 'contains-control-chars',
    });
  });
});
