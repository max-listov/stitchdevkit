import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { splitListLines } from '../../../../scripts/changelog-lint.ts';
import {
  answeredCommands,
  stageContext,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { moduleSpecifiers } from '../../src/module-specifiers.ts';
import { githubReleaseStage } from '../src/library/forge-stages.ts';
import { runLibraryStage } from '../src/library/release.ts';
import {
  assertChangelogRelativeLinksExist,
  buildLibraryReleaseNotes,
  defaultLinkBaseDir,
  GITHUB_RELEASE_MAX_BODY_BYTES,
  validatePublicChangelogFile,
} from '../src/library/release-notes.ts';
import {
  extractChangelogRelativeLinks,
  PUBLIC_CHANGELOG_SECTION_HEADINGS,
  type PublicChangelogFinding,
  resolveChangelogRelativePath,
  rewriteChangelogRelativeLinks,
  validatePublicChangelogSection,
} from '../src/release/public-changelog.ts';
import { checkout, declaration, VERSION } from './fixtures/library-declaration.ts';

const tempRoot = temporaryRoots();
const CYRILLIC_WORD = '\u041F\u0440\u0438\u0432\u0435\u0442';

describe('browser safety of public-changelog.ts', () => {
  test('transitive import graph contains zero node:*, bun:*, oxc-parser or stitchkit/process imports', async () => {
    const entry = path.resolve(import.meta.dir, '../src/release/public-changelog.ts');
    const seen = new Set<string>();
    const queue = [entry];
    const bareSpecifiers = new Set<string>();
    while (queue.length > 0) {
      const file = queue.pop();
      if (file === undefined || seen.has(file)) continue;
      seen.add(file);
      const source = await readFile(file, 'utf8');
      for (const edge of moduleSpecifiers(file, source)) {
        if (edge.typeOnly) continue;
        if (edge.value.startsWith('.')) {
          queue.push(Bun.resolveSync(edge.value, path.dirname(file)));
          continue;
        }
        expect(edge.value.startsWith('node:')).toBe(false);
        expect(edge.value === 'bun' || edge.value.startsWith('bun:')).toBe(false);
        expect(edge.value).not.toContain('oxc-parser');
        expect(edge.value).not.toContain('stitchkit/process');
        bareSpecifiers.add(edge.value);
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(4);
    expect([...bareSpecifiers].sort()).toEqual(['zod']);
  });
});

describe('Keep a Changelog 2.0.0 structure, headings and fences', () => {
  test('accepts all canonical headings in order, area subheadings, indented fences and HTML comments', () => {
    expect(PUBLIC_CHANGELOG_SECTION_HEADINGS).toEqual([
      '⚠️ Breaking changes',
      'Security',
      'Highlights',
      'Added',
      'Changed',
      'Deprecated',
      'Removed',
      'Fixed',
    ]);
    const markdown = [
      '# Changelog',
      '',
      '## 2.0.0 — 2026-12-05',
      '',
      '<!-- internal draft marker that strips cleanly -->',
      '',
      'Add Keep a Changelog 2.0.0 release validation and GitHub Release note assembly.',
      '',
      '### ⚠️ Breaking changes',
      '',
      '**Who must act:** Maintainers publishing packages with custom release scripts.',
      '',
      '**Who must act:** Consumers calling the removed legacy builder.',
      '',
      '- Remove `legacyNotes()` in favor of `buildLibraryReleaseNotes()`.',
      '  - Migration snippet:',
      '    ```ts',
      '    ## 9.9.9 — 2026-01-01',
      '    ### Fake heading inside indented fence',
      '    **Who must act:** ignored inside code block',
      '    // [fake](./missing.md) docs/fake.md ADR 0099',
      '    const literal = `<!-- kept -->`;',
      '',
      '    buildLibraryReleaseNotes({ version: "2.0.0" });',
      '    ```',
      '',
      '  - Verify `<!-- inline comment literal -->` examples remain valid.',
      '- Rename the default title helper.',
      '',
      '### Security',
      '',
      '- Refuse path traversal links escaping the repository root.',
      '',
      '### Highlights',
      '',
      '- Ship one browser-safe validator shared by CLI and web dashboards.',
      '',
      '### Added',
      '',
      '#### Release Library',
      '',
      '- Add `validatePublicChangelogFile` with optional async `extraRules`.',
      '- Add `buildLibraryReleaseNotes` with [guide](./docs/guide.md#usage).',
      '',
      '#### Contracts',
      '',
      '- Export browser-safe schemas for public changelog validation.',
      '',
      '### Changed',
      '',
      '- Preserve backticked link labels like [`UPGRADING.md`](./UPGRADING.md#v2).',
      '',
      '### Deprecated',
      '',
      '- Mark old flat changelog mode for optional compatibility only.',
      '',
      '### Removed',
      '',
      '- Drop the ad-hoc regex link parser.',
      '',
      '### Fixed',
      '',
      '- Fix breaking test flakiness when scanning indented code fences.',
      '',
      '## 1.4.0 — 2026-11-20',
      '',
      'Previous release summary.',
      '',
      '### Added',
      '',
      '- Initial release.',
      '',
    ].join('\n');

    const result = validatePublicChangelogSection({
      markdown,
      version: '2.0.0',
      policy: { requireDate: true },
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.previousVersion).toBe('1.4.0');
    expect(result.date).toBe('2026-12-05');
    expect(result.hasBreaking).toBe(true);
    expect(result.relativeLinks.map((link) => link.rawTarget)).toEqual([
      './docs/guide.md#usage',
      './UPGRADING.md#v2',
    ]);
    expect(result.context?.sections.map((section) => section.heading)).toEqual([
      '⚠️ Breaking changes',
      'Security',
      'Highlights',
      'Added',
      'Changed',
      'Deprecated',
      'Removed',
      'Fixed',
    ]);
    expect(result.context?.sections[0]?.items).toHaveLength(2);
    expect(result.context?.sections[3]?.items).toHaveLength(3);
  });

  test('supports all heading shapes including brackets, titles, bare versions and SemVer prereleases', () => {
    const shapes: readonly {
      heading: string;
      version: string;
      expectedDate: string | null;
    }[] = [
      {
        heading: '## 0.304.0 — 2026-12-05',
        version: '0.304.0',
        expectedDate: '2026-12-05',
      },
      {
        heading: '## [0.304.0] - 2026-12-05',
        version: '0.304.0',
        expectedDate: '2026-12-05',
      },
      {
        heading: '## [0.304.0] — 2026-12-05',
        version: '0.304.0',
        expectedDate: '2026-12-05',
      },
      {
        heading: '## [0.304.0](https://example.invalid/v0.304.0) (2026-12-05)',
        version: '0.304.0',
        expectedDate: '2026-12-05',
      },
      { heading: '## 0.304.0 — Autumn Release', version: '0.304.0', expectedDate: null },
      { heading: '## 0.304.0', version: '0.304.0', expectedDate: null },
      {
        heading: '## 1.0.0-rc.1+build.42 — 2026-12-05',
        version: '1.0.0-rc.1+build.42',
        expectedDate: '2026-12-05',
      },
    ];

    for (const shape of shapes) {
      const md = `${shape.heading}\n\nShip a concise plain-text release summary.\n\n### Added\n\n- Support heading variant.\n`;
      const res = validatePublicChangelogSection({
        markdown: md,
        version: shape.version,
      });
      expect(res.ok).toBe(true);
      expect(res.date).toBe(shape.expectedDate);
    }

    /* requireDate refuses undated heading and invalid calendar date (2026-02-30). */
    const undated = validatePublicChangelogSection({
      markdown:
        '## 0.304.0 — Title\n\nShip a concise plain-text summary.\n\n### Added\n\n- Item.\n',
      version: '0.304.0',
      policy: { requireDate: true },
    });
    expect(undated.ok).toBe(false);
    expect(undated.errors.map((e) => e.code)).toContain('missing-release-date');

    const badDate = validatePublicChangelogSection({
      markdown:
        '## 0.304.0 — 2026-02-30\n\nShip a concise plain-text summary.\n\n### Added\n\n- Item.\n',
      version: '0.304.0',
      policy: { requireDate: true },
    });
    expect(badDate.ok).toBe(false);
    expect(badDate.errors.map((e) => e.code)).toContain('missing-release-date');
  });

  test('refuses unclosed fences (top-level and indented), duplicate versions, and comment-only sections', () => {
    const unclosedTop = validatePublicChangelogSection({
      markdown:
        '## 1.0.0 — 2026-12-05\n\nValid summary text.\n\n### Added\n\n```ts\nconst x = 1;\n',
      version: '1.0.0',
    });
    expect(unclosedTop.ok).toBe(false);
    expect(unclosedTop.errors.map((e) => e.code)).toEqual(['unclosed-code-fence']);

    const unclosedIndented = validatePublicChangelogSection({
      markdown:
        '## 1.0.0 — 2026-12-05\n\nValid summary text.\n\n### Added\n\n- Item:\n    ```ts\n    const x = 1;\n',
      version: '1.0.0',
    });
    expect(unclosedIndented.ok).toBe(false);
    expect(unclosedIndented.errors.map((e) => e.code)).toEqual(['unclosed-code-fence']);

    const duplicate = validatePublicChangelogSection({
      markdown: [
        '## 1.0.0 — 2026-12-05',
        '',
        'Summary one here.',
        '',
        '### Added',
        '- One.',
        '',
        '## [1.0.0] - 2026-12-04',
        '',
        'Summary two here.',
        '',
        '### Added',
        '- Two.',
      ].join('\n'),
      version: '1.0.0',
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.errors.map((e) => e.code)).toEqual(['duplicate-version-section']);

    const commentOnly = validatePublicChangelogSection({
      markdown: '## 1.0.0 — 2026-12-05\n\n<!--\nTODO write notes\n-->\n',
      version: '1.0.0',
    });
    expect(commentOnly.ok).toBe(false);
    expect(commentOnly.errors.map((e) => e.code)).toContain('empty-release-notes');
  });

  test('enforces section vocabulary, ordering, non-empty sections, empty #### headings and optional sections mode', () => {
    const breakingSecond = validatePublicChangelogSection({
      markdown: [
        '## 2.0.0 — 2026-12-05',
        '',
        'Ship breaking changes with wrong section order.',
        '',
        '### Added',
        '- Feature.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '**Who must act:** Everyone.',
        '',
        '- Break API.',
      ].join('\n'),
      version: '2.0.0',
    });
    expect(breakingSecond.errors.map((e) => e.code)).toContain(
      'breaking-section-not-first',
    );

    const securityAfterAdded = validatePublicChangelogSection({
      markdown: [
        '## 1.1.0 — 2026-12-05',
        '',
        'Ship security fix after Added.',
        '',
        '### Added',
        '- Feature.',
        '',
        '### Security',
        '- Patch SSRF.',
      ].join('\n'),
      version: '1.1.0',
    });
    expect(securityAfterAdded.errors.map((e) => e.code)).toContain(
      'security-section-order',
    );

    const unknownAndDuplicateAndEmpty = validatePublicChangelogSection({
      markdown: [
        '## 1.1.0 — 2026-12-05',
        '',
        'Test invalid section shapes.',
        '',
        '### Miscellaneous',
        '- Random.',
        '',
        '### Added',
        '',
        '####   ',
        '',
        '### Added',
        '- Real item.',
      ].join('\n'),
      version: '1.1.0',
    });
    const codes = unknownAndDuplicateAndEmpty.errors.map((e) => e.code);
    expect(codes).toContain('unknown-section-heading');
    expect(codes).toContain('empty-area-heading');
    expect(codes).toContain('empty-section');
    expect(codes).toContain('duplicate-section-heading');

    /* Orphan bullets before ### are refused when sections: 'required', accepted when sections: 'optional'. */
    const flatBullets =
      '## 1.1.0 — 2026-12-05\n\nShip a concise plain-text summary.\n\n- Flat bullet.\n';
    const reqSections = validatePublicChangelogSection({
      markdown: flatBullets,
      version: '1.1.0',
    });
    expect(reqSections.errors.map((e) => e.code)).toContain('missing-section-heading');
    expect(reqSections.errors.map((e) => e.code)).toContain('orphaned-top-level-bullets');

    const optSections = validatePublicChangelogSection({
      markdown: flatBullets,
      version: '1.1.0',
      policy: { sections: 'optional' },
    });
    expect(optSections.ok).toBe(true);

    /* Custom allowedHeadings policy accepts project-specific section names. */
    const customAllowed = validatePublicChangelogSection({
      markdown:
        '## 1.1.0 — 2026-12-05\n\nShip dependency updates cleanly.\n\n### Dependencies\n\n- Bump runtime.\n',
      version: '1.1.0',
      policy: { allowedHeadings: ['⚠️ Breaking changes', 'Security', 'Dependencies'] },
    });
    expect(customAllowed.ok).toBe(true);
  });
});

describe('SemVer version calibre, breaking audience and misplaced breaking markers', () => {
  const breakingDoc = (version: string, previous: string) =>
    [
      `## ${version} — 2026-12-05`,
      '',
      'Drop deprecated runtime export.',
      '',
      '### ⚠️ Breaking changes',
      '',
      '**Who must act:** Consumers importing the deprecated export.',
      '',
      '- Remove deprecated export.',
      '',
      `## ${previous} — 2026-12-01`,
      '',
      'Previous release summary.',
      '',
      '### Added',
      '',
      '- Earlier item.',
    ].join('\n');

  const removedDoc = (version: string, previous: string) =>
    [
      `## ${version} — 2026-12-05`,
      '',
      'Remove legacy helper function.',
      '',
      '### Removed',
      '',
      '- Remove legacy helper.',
      '',
      `## ${previous} — 2026-12-01`,
      '',
      'Previous release summary.',
      '',
      '### Added',
      '',
      '- Earlier item.',
    ].join('\n');

  test('enforces 0.y.z patch prohibition while allowing 0.y.z minor and 0.0.z', () => {
    expect(
      validatePublicChangelogSection({
        markdown: breakingDoc('0.304.1', '0.304.0'),
        version: '0.304.1',
      }).errors.map((e) => e.code),
    ).toContain('breaking-in-patch');

    expect(
      validatePublicChangelogSection({
        markdown: removedDoc('0.304.1', '0.304.0'),
        version: '0.304.1',
      }).errors.map((e) => e.code),
    ).toContain('breaking-in-patch');

    expect(
      validatePublicChangelogSection({
        markdown: breakingDoc('0.305.0', '0.304.1'),
        version: '0.305.0',
      }).ok,
    ).toBe(true);

    expect(
      validatePublicChangelogSection({
        markdown: removedDoc('0.305.0', '0.304.1'),
        version: '0.305.0',
      }).ok,
    ).toBe(true);

    expect(
      validatePublicChangelogSection({
        markdown: breakingDoc('0.0.2', '0.0.1'),
        version: '0.0.2',
      }).ok,
    ).toBe(true);
  });

  test('enforces >=1.0.0 prohibition in BOTH patch and minor bumps while allowing major bumps', () => {
    expect(
      validatePublicChangelogSection({
        markdown: breakingDoc('1.2.1', '1.2.0'),
        version: '1.2.1',
      }).errors.map((e) => e.code),
    ).toContain('breaking-in-patch');

    expect(
      validatePublicChangelogSection({
        markdown: breakingDoc('1.3.0', '1.2.1'),
        version: '1.3.0',
      }).errors.map((e) => e.code),
    ).toContain('breaking-in-minor');

    expect(
      validatePublicChangelogSection({
        markdown: removedDoc('1.3.0', '1.2.1'),
        version: '1.3.0',
      }).errors.map((e) => e.code),
    ).toContain('breaking-in-minor');

    expect(
      validatePublicChangelogSection({
        markdown: breakingDoc('2.0.0', '1.3.0'),
        version: '2.0.0',
      }).ok,
    ).toBe(true);

    expect(
      validatePublicChangelogSection({
        markdown: removedDoc('2.0.0', '1.3.0'),
        version: '2.0.0',
      }).ok,
    ).toBe(true);
  });

  test('refuses breaking markers outside ### ⚠️ Breaking changes and checks audience + bullets inside it', () => {
    const misplacedWho = validatePublicChangelogSection({
      markdown: [
        '## 2.0.0 — 2026-12-05',
        '',
        'Misplaced breaking notice in Fixed section.',
        '',
        '### Fixed',
        '',
        '**Who must act:** Everyone updating today.',
        '',
        '- Fixed behavior.',
      ].join('\n'),
      version: '2.0.0',
    });
    expect(misplacedWho.errors.map((e) => e.code)).toContain(
      'breaking-outside-breaking-section',
    );

    const misplacedLeadingBreaking = validatePublicChangelogSection({
      markdown: [
        '## 1.2.1 — 2026-12-05',
        '',
        'Misplaced breaking bullet in Changed section.',
        '',
        '### Changed',
        '',
        '- **Breaking:** drop Node 18.',
        '',
        '## 1.2.0 — 2026-12-01',
        '',
        'Earlier summary.',
        '',
        '### Added',
        '- Older.',
      ].join('\n'),
      version: '1.2.1',
    });
    expect(misplacedLeadingBreaking.errors.map((e) => e.code)).toContain(
      'breaking-outside-breaking-section',
    );
    expect(misplacedLeadingBreaking.errors.map((e) => e.code)).toContain(
      'breaking-in-patch',
    );

    const missingAudience = validatePublicChangelogSection({
      markdown: [
        '## 2.0.0 — 2026-12-05',
        '',
        'Missing audience line in breaking section.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '- Remove old API.',
      ].join('\n'),
      version: '2.0.0',
    });
    expect(missingAudience.errors.map((e) => e.code)).toEqual([
      'missing-breaking-audience',
    ]);

    const audienceWithoutBullets = validatePublicChangelogSection({
      markdown: [
        '## 2.0.0 — 2026-12-05',
        '',
        'Breaking section has audience but zero bullets.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '**Who must act:** Everyone.',
      ].join('\n'),
      version: '2.0.0',
    });
    expect(audienceWithoutBullets.errors.map((e) => e.code)).toEqual([
      'empty-breaking-section',
    ]);
  });
});

describe('split bullet lists, Cyrillic refusal, soft warnings and extraRules', () => {
  test('flags split sibling top-level bullets and Cyrillic text while allowing structured gaps', () => {
    const splitAndCyrillic = validatePublicChangelogSection({
      markdown: [
        '## 1.1.0 — 2026-12-05',
        '',
        'Ship list formatting validation.',
        '',
        '### Added',
        '',
        '- First item.',
        '',
        `- Second item ${CYRILLIC_WORD}.`,
      ].join('\n'),
      version: '1.1.0',
    });
    expect(splitAndCyrillic.ok).toBe(false);
    expect(splitAndCyrillic.errors.map((e) => e.code)).toEqual([
      'split-bullet-list',
      'non-english-cyrillic',
    ]);

    /* scripts/changelog-lint.ts allows ### and #### headings while catching sibling bullet splits. */
    const structuredOk = [
      '# Changelog',
      '',
      '## 1.1.0 — 2026-12-05',
      '',
      'Summary paragraph.',
      '',
      '### Added',
      '',
      '#### CLI',
      '',
      '- One.',
      '  - Sub-item.',
      '',
      '- Two.',
      '',
      '#### Runtime',
      '',
      '- Three.',
      '- Four.',
    ].join('\n');
    expect(splitListLines(structuredOk, '1.1.0')).toEqual([]);

    const structuredSplit = [
      '# Changelog',
      '',
      '## 1.1.0 — 2026-12-05',
      '',
      'Summary paragraph.',
      '',
      '### Added',
      '',
      '- One.',
      '',
      '- Two.',
    ].join('\n');
    expect(splitListLines(structuredSplit, '1.1.0')).toEqual([10]);
  });

  test('emits soft warnings without failing ok: headline length excludes raw URLs, unlinked doc paths and ADRs', () => {
    const longUrl = `https://github.com/example/sdk-suite/blob/v1.1.0/${'segment/'.repeat(30)}guide.md`;
    const shortWithLongUrl = validatePublicChangelogSection({
      markdown: [
        '## 1.1.0 — 2026-12-05',
        '',
        'Keep bullet headlines concise even with long link targets.',
        '',
        '### Added',
        '',
        `- Add feature documented in [the migration guide](${longUrl}) and [ADR 0042](docs/adr/0042.md).`,
        `  - Indented sub-bullet with ${'detail '.repeat(60)}never trips headline length.`,
      ].join('\n'),
      version: '1.1.0',
    });
    expect(shortWithLongUrl.ok).toBe(true);
    expect(shortWithLongUrl.warnings).toEqual([]);

    const warningsCase = validatePublicChangelogSection({
      markdown: [
        '## 1.1.0 — 2026-12-05',
        '',
        'Exercise all three non-blocking soft warnings.',
        '',
        '### Added',
        '',
        `- ${'Long headline sentence '.repeat(16)}exceeds limit.`,
        '- Mention bare docs/architecture/release-library.md and backticked `docs/guide.md`.',
        '- Mention unlinked (→ ADR 0042) and ADR-0099 without markdown links.',
      ].join('\n'),
      version: '1.1.0',
    });
    expect(warningsCase.ok).toBe(true);
    expect(warningsCase.errors).toEqual([]);
    const warningCodes = warningsCase.warnings.map((w) => w.code);
    expect(warningCodes).toContain('bullet-too-long');
    expect(warningCodes.filter((c) => c === 'unlinked-doc-path')).toHaveLength(2);
    expect(warningCodes.filter((c) => c === 'unlinked-adr-reference')).toHaveLength(2);
  });

  test('supports sync extraRules with rich PublicChangelogRuleContext', () => {
    const requiresAffectsAndUpgrade = (ctx: {
      hasBreaking: boolean;
      sectionBody: string;
      relativeLinks: readonly { path: string }[];
    }): PublicChangelogFinding[] => {
      if (!ctx.hasBreaking) return [];
      const out: PublicChangelogFinding[] = [];
      if (!ctx.sectionBody.includes('**Affects:**')) {
        out.push({
          severity: 'error',
          code: 'missing-breaking-affects',
          message: 'breaking section must declare "**Affects:**"',
        });
      }
      if (!ctx.relativeLinks.some((link) => link.path.endsWith('UPGRADING.md'))) {
        out.push({
          severity: 'error',
          code: 'missing-upgrading-link',
          message: 'breaking section must link to UPGRADING.md',
        });
      }
      return out;
    };

    const failing = validatePublicChangelogSection({
      markdown: [
        '## 2.0.0 — 2026-12-05',
        '',
        'Break consumer contract without framework markers.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '**Who must act:** Framework apps.',
        '',
        '- Drop old middleware.',
      ].join('\n'),
      version: '2.0.0',
      extraRules: [requiresAffectsAndUpgrade],
    });
    expect(failing.ok).toBe(false);
    expect(failing.errors.map((e) => e.code)).toEqual([
      'missing-breaking-affects',
      'missing-upgrading-link',
    ]);
  });
});

describe('relative links extraction, rewriting and filesystem / commit-tree validation across 4 repo layouts', () => {
  test('extracts ./ and bare relative links, preserves backticked labels, skips inline code and flags /root-relative', () => {
    const sample = [
      'See [`UPGRADING.md`](./UPGRADING.md#v0-2), [Guide](docs/guide.md?plain=1#top),',
      '[Root](/docs/bad.md), [HTTPS](https://example.invalid/a.md), [Anchor](#local),',
      '[Mail](mailto:dev@example.invalid), [Proto](//cdn.example.invalid/x.js),',
      'and inline code `[ignored](./not-a-link.md)`.',
    ].join('\n');
    const links = extractChangelogRelativeLinks(sample);
    expect(links).toEqual([
      {
        line: 1,
        label: '`UPGRADING.md`',
        rawTarget: './UPGRADING.md#v0-2',
        path: './UPGRADING.md',
        anchor: '#v0-2',
        rootRelative: false,
      },
      {
        line: 1,
        label: 'Guide',
        rawTarget: 'docs/guide.md?plain=1#top',
        path: 'docs/guide.md',
        anchor: '#top',
        rootRelative: false,
      },
      {
        line: 2,
        label: 'Root',
        rawTarget: '/docs/bad.md',
        path: '/docs/bad.md',
        anchor: '',
        rootRelative: true,
      },
    ]);

    expect(defaultLinkBaseDir('packages/sdk/CHANGELOG.md')).toBe('packages/sdk');
    expect(defaultLinkBaseDir('packages/create-subpackage/CHANGELOG.md')).toBe(
      'packages/create-subpackage',
    );
    expect(defaultLinkBaseDir('CHANGELOG.md')).toBe('');
    expect(defaultLinkBaseDir('./CHANGELOG.md')).toBe('');

    expect(resolveChangelogRelativePath('packages/sdk', '../../docs/spec.md')).toEqual({
      ok: true,
      path: 'docs/spec.md',
    });
    expect(resolveChangelogRelativePath('packages/sdk', '../../../escape.md')).toEqual({
      ok: false,
      reason: 'escapes-root',
    });
    expect(resolveChangelogRelativePath('packages/sdk', '/docs/spec.md')).toEqual({
      ok: false,
      reason: 'root-relative',
    });
  });

  test('rewrites relative links from subpackage linkBaseDir and refuses root-relative or traversal escapes', () => {
    const subpackageNotes = [
      'Upgrade details in [`UPGRADING.md`](./UPGRADING.md#v0-2) and [Root Spec](../../docs/spec.md).',
      'Inline `[untouched](./missing.md)` stays literal.',
      '    ```md',
      '    [fenced](./also-untouched.md)',
      '    ```',
    ].join('\n');

    const rewritten = rewriteChangelogRelativeLinks(subpackageNotes, {
      repository: 'example/web-framework',
      ref: 'create-subpackage@0.2.0',
      linkBaseDir: 'packages/create-subpackage',
    });
    expect(rewritten).toContain(
      '[`UPGRADING.md`](https://github.com/example/web-framework/blob/create-subpackage@0.2.0/packages/create-subpackage/UPGRADING.md#v0-2)',
    );
    expect(rewritten).toContain(
      '[Root Spec](https://github.com/example/web-framework/blob/create-subpackage@0.2.0/docs/spec.md)',
    );
    expect(rewritten).toContain('Inline `[untouched](./missing.md)` stays literal.');
    expect(rewritten).toContain('    [fenced](./also-untouched.md)');

    expect(() =>
      rewriteChangelogRelativeLinks('[Bad](/docs/spec.md)', {
        repository: 'example/web-framework',
        ref: 'v1.0.0',
      }),
    ).toThrow('changelog-relative-link-invalid');

    expect(() =>
      rewriteChangelogRelativeLinks('[Escape](../../outside.md)', {
        repository: 'example/web-framework',
        ref: 'v1.0.0',
        linkBaseDir: 'packages',
      }),
    ).toThrow('changelog-relative-link-invalid');
  });

  test('validates disk files, async Git commit-tree exists seam, and buildLibraryReleaseNotes including 125 KB fallback', async () => {
    const root = await tempRoot('public-changelog-suite-');
    await mkdir(path.join(root, 'packages/create-subpackage'), { recursive: true });
    await mkdir(path.join(root, 'docs/architecture'), { recursive: true });
    await writeFile(
      path.join(root, 'packages/create-subpackage/UPGRADING.md'),
      '# Upgrading\n',
    );
    await writeFile(path.join(root, 'docs/architecture/spec.md'), '# Spec\n');
    await writeFile(
      path.join(root, 'packages/create-subpackage/CHANGELOG.md'),
      [
        '# Changelog',
        '',
        '## 0.2.0 — 2026-12-05',
        '',
        'Ship subpackage release notes with rewritten links and async rules.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '**Who must act:** Projects scaffolding templates with this subpackage.',
        '**Affects:** CLI template output',
        '',
        '- Update template layout per [`UPGRADING.md`](./UPGRADING.md#v0-2).',
        '',
        '### Added',
        '',
        '- Document the contract in [spec.md](../../docs/architecture/spec.md).',
        '',
        '## 0.1.0 — 2026-11-01',
        '',
        'Initial subpackage release.',
        '',
        '### Added',
        '',
        '- Initial scaffold.',
        '',
      ].join('\n'),
    );

    const validation = await validatePublicChangelogFile({
      root,
      changelogPath: 'packages/create-subpackage/CHANGELOG.md',
      version: '0.2.0',
      policy: { requireDate: true },
      extraRules: [
        async (ctx) => {
          await Promise.resolve();
          return ctx.hasBreaking && !ctx.sectionBody.includes('**Affects:**')
            ? [{ severity: 'error', code: 'missing-affects', message: 'missing Affects' }]
            : [];
        },
      ],
    });
    expect(validation.ok).toBe(true);
    expect(validation.previousVersion).toBe('0.1.0');

    const notes = await buildLibraryReleaseNotes({
      root,
      changelogPath: 'packages/create-subpackage/CHANGELOG.md',
      version: '0.2.0',
      tag: 'create-subpackage@0.2.0',
      repository: 'example/web-framework',
      policy: { requireDate: true },
      installBlock: '```bash\nbun create subpackage@0.2.0\n```',
      signedAssets: {
        keyId: 'example-release-2026',
        assets: [
          {
            name: 'create-subpackage-0.2.0.tgz',
            sha256: 'a'.repeat(64),
            detail: 'matching npm tarball',
          },
          { name: 'SHA256SUMS' },
        ],
        verifyCommand: 'devkit verify --signed-release --release-key key.pem',
      },
      footerLines: ['Published via trusted OIDC provenance.'],
    });
    expect(notes).toContain(
      '[`UPGRADING.md`](https://github.com/example/web-framework/blob/create-subpackage@0.2.0/packages/create-subpackage/UPGRADING.md#v0-2)',
    );
    expect(notes).toContain(
      '[spec.md](https://github.com/example/web-framework/blob/create-subpackage@0.2.0/docs/architecture/spec.md)',
    );
    expect(notes).toContain('### Install\n\n```bash\nbun create subpackage@0.2.0\n```');
    expect(notes).toContain('### Signed Assets (`keyId: example-release-2026`)');
    expect(notes).toContain('devkit verify --signed-release --release-key key.pem');
    expect(notes).toContain('Published via trusted OIDC provenance.');
    expect(notes).toContain(
      '**Full Changelog:** https://github.com/example/web-framework/compare/create-subpackage@0.1.0...create-subpackage@0.2.0',
    );

    /* previousTag: null omits the Full Changelog compare link. */
    const withoutCompare = await buildLibraryReleaseNotes({
      root,
      changelogPath: 'packages/create-subpackage/CHANGELOG.md',
      version: '0.2.0',
      tag: 'create-subpackage@0.2.0',
      repository: 'example/web-framework',
      previousTag: null,
    });
    expect(withoutCompare).not.toContain('**Full Changelog:**');

    /* Git commit-tree exists seam validates targets without touching disk. */
    const seenPaths: string[] = [];
    await assertChangelogRelativeLinksExist({
      root,
      markdown: 'Read [Spec](docs/committed-only.md) and [Guide](./GUIDE.md).',
      linkBaseDir: '',
      exists: async (repoRelativePath) => {
        seenPaths.push(repoRelativePath);
        return (
          repoRelativePath === 'docs/committed-only.md' || repoRelativePath === 'GUIDE.md'
        );
      },
    });
    expect(seenPaths).toEqual(['docs/committed-only.md', 'GUIDE.md']);

    await expect(
      assertChangelogRelativeLinksExist({
        root,
        markdown: 'Read [Missing](docs/absent.md).',
        exists: () => false,
      }),
    ).rejects.toThrow('broken-relative-link');

    /* Oversized body falls back cleanly to a link to the tag's CHANGELOG.md within maxBodyBytes. */
    const hugeBullet = `- ${'Release detail entry. '.repeat(250)}`;
    const hugeBody = [
      '# Changelog',
      '',
      '## 1.0.0 — 2026-12-05',
      '',
      'Initial release with very large changelog.',
      '',
      '### Added',
      '',
      ...Array.from({ length: 30 }, () => hugeBullet),
      '',
    ].join('\n');
    expect(Buffer.byteLength(hugeBody, 'utf8')).toBeGreaterThan(
      GITHUB_RELEASE_MAX_BODY_BYTES,
    );
    await writeFile(path.join(root, 'CHANGELOG.md'), hugeBody);

    const warningsSeen: PublicChangelogFinding[] = [];
    const fallbackNotes = await buildLibraryReleaseNotes({
      root,
      changelogPath: 'CHANGELOG.md',
      version: '1.0.0',
      tag: 'v1.0.0',
      repository: 'example/single-lib',
      onWarning: (warning) => warningsSeen.push(warning),
    });
    expect(Buffer.byteLength(fallbackNotes, 'utf8')).toBeLessThanOrEqual(
      GITHUB_RELEASE_MAX_BODY_BYTES,
    );
    expect(fallbackNotes).toContain('Initial release with very large changelog.');
    expect(fallbackNotes).toContain(
      'https://github.com/example/single-lib/blob/v1.0.0/CHANGELOG.md',
    );
    expect(warningsSeen.some((w) => w.code === 'bullet-too-long')).toBe(true);
  });
});

describe('releaseTitle declaration and githubReleaseStage guards', () => {
  test('passes releaseTitle to gh release create, defaults to tag.name, and refuses empty, multiline or duplicated prefix titles', async () => {
    const root = await checkout();
    const assetsDir = path.join(root, `dist/v${VERSION}`);
    await mkdir(assetsDir, { recursive: true });
    await writeFile(path.join(assetsDir, `example-lib-${VERSION}.tgz`), 'archive\n');

    const okCommands = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: 'a'.repeat(40) };
      if (startsWith(argv, 'gh', 'api')) return { stdout: '[]' };
      return undefined;
    });
    await githubReleaseStage(stageContext(root, okCommands.commands, VERSION), {
      repository: 'owner/example-lib',
      directory: `dist/v${VERSION}`,
      title: `ExampleLib v${VERSION}`,
      notes: async () => 'Release notes body\n',
    });
    const created = okCommands.asked.find((argv) =>
      startsWith(argv, 'gh', 'release', 'create'),
    );
    expect(created).toContain('--title');
    const titleIdx = created?.indexOf('--title') ?? -1;
    expect(created?.[titleIdx + 1]).toBe(`ExampleLib v${VERSION}`);

    /* runLibraryStage forwards declaration.releaseTitle to githubReleaseStage. */
    const stageCommands = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: 'a'.repeat(40) };
      if (startsWith(argv, 'gh', 'api')) return { stdout: '[]' };
      return undefined;
    });
    const baseDecl = declaration();
    const toolsDir = path.join(root, 'dist/tools-v0.4.0');
    await mkdir(toolsDir, { recursive: true });
    await writeFile(path.join(toolsDir, 'example-tools-0.4.0.tgz'), 'tools\n');
    await runLibraryStage(
      {
        ...baseDecl,
        releaseTitle: (tag) => `Example ${tag.name}`,
      },
      stageContext(root, stageCommands.commands, VERSION),
      'github-release',
    );
    const createdTitles = stageCommands.asked
      .filter((argv) => startsWith(argv, 'gh', 'release', 'create'))
      .map((argv) => argv[argv.indexOf('--title') + 1]);
    expect(createdTitles).toEqual([`Example v${VERSION}`, 'Example tools-v0.4.0']);

    /* Negative controls: empty, whitespace, multiline, and duplicated package prefix refuse BEFORE gh. */
    const invalidTitles = [
      '',
      '   ',
      'ExampleLib\nv1.2.0',
      'ExampleLib\rv1.2.0',
      'create-subpackage create-subpackage-0.2.0',
      '@scope/pkg @scope/pkg-1.0.0',
    ];
    for (const badTitle of invalidTitles) {
      const guardCommands = answeredCommands(() => undefined);
      await expect(
        githubReleaseStage(stageContext(root, guardCommands.commands, VERSION), {
          repository: 'owner/example-lib',
          directory: `dist/v${VERSION}`,
          title: badTitle,
          notes: async () => 'Release notes body\n',
        }),
      ).rejects.toThrow('release-title-invalid');
      expect(guardCommands.asked).toEqual([]);
    }
  });

  test('skips HTML comments during link rewriting, guards prerelease-to-final calibre, and preserves nested indented fences', async () => {
    const root = await tempRoot('public-changelog-html-fence-');
    await writeFile(path.join(root, 'GUIDE.md'), '# Guide\n');
    const changelogPath = path.join(root, 'CHANGELOG.md');
    const markdown = [
      '# Changelog',
      '',
      '## 1.2.0 — 2026-12-05',
      '',
      'Adds public changelog link rewriting that leaves HTML comments untouched.',
      '',
      '<!-- [draft-root](/docs/hidden.md) [draft-escape](../../../secret.md) [draft-rel](./GUIDE.md) -->',
      '<!--',
      '[multiline-root](/docs/multiline.md)',
      '-->',
      '',
      '### Added',
      '',
      '- Document usage in [the guide](./GUIDE.md).',
      '```markdown',
      'Nested example fence inside top-level fence:',
      '    ```ts',
      '    export const sample = 1;',
      '    ```',
      '```',
      '',
    ].join('\n');
    await writeFile(changelogPath, markdown);

    const validated = await validatePublicChangelogFile({
      root,
      changelogPath: 'CHANGELOG.md',
      version: '1.2.0',
      previousVersion: '1.1.0',
    });
    expect(validated.ok).toBe(true);
    expect(validated.errors).toEqual([]);

    const notes = await buildLibraryReleaseNotes({
      root,
      changelogPath: 'CHANGELOG.md',
      version: '1.2.0',
      previousVersion: '1.1.0',
      repository: 'owner/example-lib',
      tag: 'v1.2.0',
      previousTag: 'v1.1.0',
    });
    expect(notes).toContain('https://github.com/owner/example-lib/blob/v1.2.0/GUIDE.md');
    expect(notes).toContain(
      '<!-- [draft-root](/docs/hidden.md) [draft-escape](../../../secret.md) [draft-rel](./GUIDE.md) -->',
    );
    expect(notes).toContain('[multiline-root](/docs/multiline.md)');

    /* Prerelease-to-final graduation keeps SemVer calibre enforcement intact. */
    const patchFromRc = validatePublicChangelogSection({
      markdown: [
        '## 0.304.1 — 2026-12-05',
        '',
        'Fixes a bug after release candidate testing.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '**Who must act:** All consumers.',
        '',
        '- Drop old flag.',
      ].join('\n'),
      version: '0.304.1',
      previousVersion: '0.304.1-rc.1',
    });
    expect(patchFromRc.errors.some((e) => e.code === 'breaking-in-patch')).toBe(true);

    const minorFromRc = validatePublicChangelogSection({
      markdown: [
        '## 1.2.0 — 2026-12-05',
        '',
        'Adds new capabilities after release candidate testing.',
        '',
        '### ⚠️ Breaking changes',
        '',
        '**Who must act:** All consumers.',
        '',
        '- Drop old flag.',
      ].join('\n'),
      version: '1.2.0',
      previousVersion: '1.2.0-rc.1',
    });
    expect(minorFromRc.errors.some((e) => e.code === 'breaking-in-minor')).toBe(true);

    /* Two consecutive leading summary paragraphs fail when summaryPolicy is required and pass when optional. */
    const twoSummariesMarkdown = [
      '## 1.2.0 — 2026-12-05',
      '',
      'First leading summary paragraph for this release.',
      '',
      'Second leading summary paragraph that breaks the single-summary rule.',
      '',
      '### Added',
      '',
      '- Add release notes validator coverage.',
    ].join('\n');
    const refusedTwoSummaries = validatePublicChangelogSection({
      markdown: twoSummariesMarkdown,
      version: '1.2.0',
      previousVersion: '1.1.0',
    });
    expect(refusedTwoSummaries.ok).toBe(false);
    expect(
      refusedTwoSummaries.errors.some(
        (e) =>
          e.code === 'invalid-summary' &&
          e.message.includes('multiple-summary-paragraphs'),
      ),
    ).toBe(true);
    const allowedOptional = validatePublicChangelogSection({
      markdown: twoSummariesMarkdown,
      version: '1.2.0',
      previousVersion: '1.1.0',
      policy: { summary: 'optional' },
    });
    expect(allowedOptional.ok).toBe(true);
  });
});
