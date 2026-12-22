import { describe, expect, test } from 'bun:test';
import {
  canCarryVersionNotes,
  hasUnreleasedNotes,
  nextVersionNotes,
  productReleaseNotes,
  releaseNotesMissing,
  returnedVersionNotes,
  returnVersionNotesToUnreleased,
  type SupersededDeploymentState,
  type SupersededVersion,
} from '../src/product/product-changelog.ts';
import {
  splitCategoryParts,
  splitComponentParts,
} from '../src/product/product-changelog-scan.ts';
import { RELEASE_PROGRESS_TEXT_MAX } from '../src/progress/progress-contract.ts';
import {
  splitLeadingChangelogSummary,
  validateChangelogSummary,
} from '../src/release/changelog-summary.ts';

const recomposition = { notesRequired: false };
const changedDelivery = { notesRequired: true };

const earlier = '## 2026.10.21.5 — 2026-10-21\n\n- Earlier delivery of the fixture.\n';

describe('a version takes the notes of what it delivers', () => {
  test('a correction to old notes only counts as a return when a whole copy appears under Unreleased', () => {
    const version = '2026.10.21.5';
    const notes = '- The endpoint now answers within a second.';
    const section = (pending: string, released: string) =>
      `## [Unreleased]\n\n### web\n\n${pending}\n\n## ${version}\n\n${released}\n`;
    const before = section(notes, notes);
    const corrected = '- The endpoint answers within one second.';
    expect(returnedVersionNotes(before, section(notes, corrected), version)).toBe(false);
    expect(
      returnedVersionNotes(before, section(`${notes}\n${notes}`, corrected), version),
    ).toBe(true);
    expect(
      returnedVersionNotes(before, section(`${notes}\n${notes}`, notes), version),
    ).toBe(false);
  });

  test('a new composition without Unreleased goes under the changelog title and names its components', () => {
    expect(
      nextVersionNotes(`# Changelog\n\n${earlier}`, '2026.10.21.6', {
        ...recomposition,
        components: ['backend', 'web'],
      }),
    ).toBe(
      `# Changelog\n\n## 2026.10.21.6 — 2026-10-21\n\nPublish selected components: backend, web.\n\n${earlier}`,
    );
    expect(
      nextVersionNotes('- Bare notes.\n', '2026.10.21.6', {
        ...recomposition,
        components: ['web'],
      }),
    ).toBe(
      '## 2026.10.21.6 — 2026-10-21\n\nPublish selected components: web.\n\n- Bare notes.\n',
    );
  });

  test('a new composition whose Unreleased has no notes for it keeps the section and goes after it', () => {
    expect(
      nextVersionNotes(`# Changelog\n\n## [Unreleased]\n\n${earlier}`, '2026.10.21.6', {
        ...recomposition,
        components: ['web'],
      }),
    ).toBe(
      `# Changelog\n\n## [Unreleased]\n\n## 2026.10.21.6 — 2026-10-21\n\nPublish selected components: web.\n\n${earlier}`,
    );
    expect(
      nextVersionNotes(
        '## Unreleased\n\n### mobile\n\n- Screen keeps its scroll.',
        '2026.10.21.6',
        {
          ...recomposition,
          components: ['web'],
        },
      ),
    ).toBe(
      '## Unreleased\n\n### mobile\n\n- Screen keeps its scroll.\n\n## 2026.10.21.6 — 2026-10-21\n\nPublish selected components: web.\n\n',
    );
  });

  test('component parts of Unreleased go with the components the version delivers', () => {
    const changelog = `# Changelog\n\n## Unreleased\n\n- Shared fix of the session store.\n\n### backend\n\n- API answers in one round trip.\n\n### mobile\n\n- Screen keeps its scroll.\n\n${earlier}`;
    expect(
      nextVersionNotes(changelog, '2026.10.21.6', {
        ...changedDelivery,
        components: ['backend', 'web'],
      }),
    ).toBe(
      `# Changelog\n\n## Unreleased\n\n### mobile\n\n- Screen keeps its scroll.\n\n## 2026.10.21.6 — 2026-10-21\n\n- Shared fix of the session store.\n\n### backend\n\n- API answers in one round trip.\n\n${earlier}`,
    );
    /* Without components the whole section is the version's, another component's part included. */
    expect(nextVersionNotes(changelog, '2026.10.21.6', changedDelivery)).toContain(
      '## 2026.10.21.6 — 2026-10-21\n\n- Shared fix of the session store.\n\n### backend\n\n- API answers in one round trip.\n\n### mobile',
    );
  });

  test('a changed delivery without notes of its own has no section, with components and without', () => {
    for (const changelog of [
      `# Changelog\n\n${earlier}`,
      `# Changelog\n\n## Unreleased\n\n${earlier}`,
      `# Changelog\n\n## Unreleased\n\n- TODO\n\n${earlier}`,
    ]) {
      expect(
        nextVersionNotes(changelog, '2026.10.21.6', {
          ...changedDelivery,
          components: ['backend'],
        }),
      ).toBeNull();
      expect(nextVersionNotes(changelog, '2026.10.21.6', changedDelivery)).toBeNull();
    }
    expect(
      nextVersionNotes(
        `# Changelog\n\n## Unreleased\n\n### mobile\n\n- Screen keeps its scroll.\n\n${earlier}`,
        '2026.10.21.6',
        { ...changedDelivery, components: ['backend'] },
      ),
    ).toBeNull();
    /* The control: one line of real notes is enough. */
    expect(
      nextVersionNotes(
        `# Changelog\n\n## Unreleased\n\n- The backend answers in one round trip.\n\n${earlier}`,
        '2026.10.21.6',
        { ...changedDelivery, components: ['backend'] },
      ),
    ).toContain(
      '## 2026.10.21.6 — 2026-10-21\n\n- The backend answers in one round trip.',
    );
  });

  test('Unreleased notes are judged by the judgement the node applies', () => {
    expect(
      hasUnreleasedNotes('## Unreleased\n\n- The backend answers faster.\n'),
    ).toBeTrue();
    expect(hasUnreleasedNotes('## Unreleased\n\n- tbd\n')).toBeFalse();
    expect(hasUnreleasedNotes('## Unreleased\n')).toBeFalse();
    expect(hasUnreleasedNotes(earlier)).toBeFalse();
  });
});

describe('a refusal for missing notes names the version it supersedes', () => {
  const changelog =
    '# Changelog\n\n## 2026.10.21.5 — 2026-10-21\n\n- The backend answers in one round trip.\n\n```release-tasks\ndelivered: [a]\n```\n\n## 2026.10.21.4 — 2026-10-21\n\n- Older.\n';
  const superseded = (serving: SupersededVersion['serving']): SupersededVersion => ({
    version: '2026.10.21.5',
    tag: 'v2026.10.21.5',
    sha: 'a'.repeat(40),
    serving,
  });
  const refusal = (serving: SupersededVersion['serving'], text = changelog) =>
    releaseNotesMissing({
      next: '2026.10.21.6',
      changelogFile: 'CHANGELOG.md',
      changelog: text,
      components: ['backend'],
      superseded: superseded(serving),
      by: 'naming',
    }).message.split('\n');

  test('the first line carries the code, the versions, the tag and what to do; the notes follow', () => {
    const [first, then, located, ...notes] = refusal({ relation: 'unknown' });
    expect(first).toBe(
      'product-notes-missing-or-ambiguous: 2026.10.21.6 — "## Unreleased" has no notes for the delivery changed since 2026.10.21.5 (v2026.10.21.5 aaaaaaaaaaaa); nothing was written. If 2026.10.21.5 never served, move its notes under "## Unreleased"; otherwise describe this release there.',
    );
    expect(then).toBe(
      'Whether a deployment serves 2026.10.21.5 was not read. Components without notes: backend. Then commit, run `devkit verify --gate .` on that commit and deploy again.',
    );
    expect(located).toBe('Notes of 2026.10.21.5 (CHANGELOG.md lines 3–9):');
    expect(notes).toEqual([
      '- The backend answers in one round trip.',
      '',
      '```release-tasks',
      'delivered: [a]',
      '```',
    ]);
  });

  test('what the deployment serves decides the advice', () => {
    const [contains, servesIt] = refusal({ relation: 'contains', sha: 'b'.repeat(40) });
    expect(contains).toEndWith('Describe this release under "## Unreleased".');
    expect(servesIt).toStartWith(
      'This deployment serves bbbbbbbbbbbb, which contains 2026.10.21.5: keep its notes.',
    );
    expect(refusal({ relation: 'lacks', sha: 'c'.repeat(40) })[1]).toStartWith(
      'This deployment serves cccccccccccc, which does not contain 2026.10.21.5.',
    );
    expect(refusal({ relation: 'none' })[1]).toStartWith(
      'This deployment serves no release yet.',
    );
  });

  test('the first line fits the progress stream in every case', () => {
    const relations: SupersededVersion['serving'][] = [
      { relation: 'contains', sha: 'b'.repeat(40) },
      { relation: 'lacks', sha: 'c'.repeat(40) },
      { relation: 'none' },
      { relation: 'unknown' },
    ];
    const wordings: ('naming' | 'check')[] = ['naming', 'check'];
    for (const serving of relations)
      for (const by of wordings) {
        const [first] = releaseNotesMissing({
          next: by === 'naming' ? '2026.12.31.99' : 'the version after 2026.12.31.98',
          changelogFile: 'apps/product/CHANGELOG.md',
          changelog: '## 2026.12.31.98 — 2026-12-31\n\n- The delivery of the day.\n',
          components: [
            'backend-application',
            'direct-messages-worker',
            'frontend-web-client',
          ],
          superseded: {
            version: '2026.12.31.98',
            tag: 'product-release-2026.12.31.98',
            sha: 'd'.repeat(40),
            serving,
          },
          by,
        }).message.split('\n');
        expect(first?.length ?? 0).toBeLessThanOrEqual(RELEASE_PROGRESS_TEXT_MAX);
        expect(first).toStartWith('product-notes-missing-or-ambiguous: ');
      }
  });

  test('a long section is quoted up to its bound, and a CRLF section is still found', () => {
    const long = `## 2026.10.21.5 — 2026-10-21\n\n${Array.from({ length: 40 }, (_, line) => `- Line ${line}.`).join('\n')}\n`;
    const quoted = refusal({ relation: 'unknown' }, long);
    expect(quoted).toContain('- Line 29.');
    expect(quoted).not.toContain('- Line 30.');
    expect(quoted.at(-1)).toBe('… 10 more lines in CHANGELOG.md');
    expect(refusal({ relation: 'unknown' }, changelog.replaceAll('\n', '\r\n'))[2]).toBe(
      'Notes of 2026.10.21.5 (CHANGELOG.md lines 3–9):',
    );
  });

  test('a superseded version without notes of its own asks only for notes', () => {
    for (const text of [
      '# Changelog\n',
      '## 2026.10.21.5 — 2026-10-21\n\n## 2026.10.21.4\n\n- Older.\n',
    ]) {
      const message = refusal({ relation: 'unknown' }, text);
      expect(message).toHaveLength(2);
      expect(message[0]).toEndWith('Describe this release under "## Unreleased".');
    }
  });

  test('the check words the refusal as a prediction', () => {
    const [first] = releaseNotesMissing({
      next: 'the version after 2026.10.21.5',
      changelogFile: 'CHANGELOG.md',
      changelog,
      superseded: superseded({ relation: 'unknown' }),
      by: 'check',
    }).message.split('\n');
    expect(first).toContain('; naming would refuse it.');
    expect(first).not.toContain('nothing was written');
  });

  test('deployment states keep the first line within the progress budget and never advise moving verified notes', () => {
    const states: SupersededDeploymentState[] = [
      'verified',
      'running',
      'not-attempted',
      'unknown',
    ];
    const relations: SupersededVersion['serving'][] = [
      { relation: 'lacks', sha: 'c'.repeat(40) },
      { relation: 'none' },
    ];
    for (const deploymentState of states) {
      for (const serving of relations) {
        const [first, then] = releaseNotesMissing({
          next: '2026.12.31.99',
          changelogFile: 'apps/product/CHANGELOG.md',
          changelog: '## 2026.12.31.98 — 2026-12-31\n\n- The delivery of the day.\n',
          components: ['backend-application', 'frontend-web-client'],
          superseded: {
            version: '2026.12.31.98',
            tag: 'product-release-2026.12.31.98',
            sha: 'd'.repeat(40),
            serving,
            deploymentState,
          },
          by: 'naming',
        }).message.split('\n');
        expect(first?.length ?? 0).toBeLessThanOrEqual(RELEASE_PROGRESS_TEXT_MAX);
        if (deploymentState === 'verified') {
          expect(first).toEndWith('Describe this release under "## Unreleased".');
          expect(first).not.toContain('move its notes');
          expect(then).toContain('was previously verified on this deployment');
        } else if (deploymentState === 'running') {
          expect(first).toEndWith(
            'Wait for that release to finish, or describe this release under "## Unreleased".',
          );
          expect(then).toContain('has an active release attempt');
        } else if (deploymentState === 'not-attempted') {
          expect(then).toContain('has no failed release attempt');
        } else {
          expect(then).toContain('could not be proven');
        }
      }
    }
  });
});

describe('returning proven-unserved version notes to Unreleased', () => {
  test('moves a single superseded version into a new Unreleased section and preserves older history', () => {
    const changelog =
      '# Changelog\n\n## 2026.12.03.1 — 2026-12-03\n\n- Add billing webhook.\n\n## 2026.12.02.1 — 2026-12-02\n\n- Previous served release.\n';
    expect(canCarryVersionNotes(changelog, '2026.12.03.1')).toBe(true);
    const returned = returnVersionNotesToUnreleased(changelog, '2026.12.03.1');
    expect(returned).toBe(
      '# Changelog\n\n## Unreleased\n\n- Add billing webhook.\n\n## 2026.12.02.1 — 2026-12-02\n\n- Previous served release.\n',
    );
    expect(nextVersionNotes(returned ?? '', '2026.12.03.2', changedDelivery)).toBe(
      '# Changelog\n\n## 2026.12.03.2 — 2026-12-03\n\n- Add billing webhook.\n\n## 2026.12.02.1 — 2026-12-02\n\n- Previous served release.\n',
    );
  });

  test('preserves CRLF endings, bare CRLF headings, bracketed Unreleased and fenced examples', () => {
    const crlf = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### web',
      '',
      '- Improve filter drawer.',
      '',
      '## 2026.12.03.1',
      '',
      '- Shared database pool tuning.',
      '',
      '```markdown',
      '## 2026.12.03.1',
      '### fake-component',
      '```',
      '',
      '### backend',
      '',
      '- Add billing webhook.',
      '',
    ].join('\r\n');
    /* Bare CRLF heading parses cleanly in productReleaseNotes too. */
    expect(productReleaseNotes(crlf, '2026.12.03.1')).toContain(
      '- Shared database pool tuning.',
    );
    expect(canCarryVersionNotes(crlf, '2026.12.03.1')).toBe(true);
    const returned = returnVersionNotesToUnreleased(crlf, '2026.12.03.1');
    expect(returned).not.toBeNull();
    expect(returned).not.toMatch(/(?<!\r)\n/);
    expect(returned).toContain('## [Unreleased]\r\n\r\n- Shared database pool tuning.');
    expect(returned).toContain(
      '```markdown\r\n## 2026.12.03.1\r\n### fake-component\r\n```',
    );
    expect(returned).toContain('### backend\r\n\r\n- Add billing webhook.');
    expect(returned).toContain('### web\r\n\r\n- Improve filter drawer.');
    /* Fenced ## 2026.12.03.1 is not treated as a second real section. */
    const next = nextVersionNotes(returned ?? '', '2026.12.03.2', {
      ...changedDelivery,
      components: ['backend'],
    });
    expect(next).toContain(
      '## [Unreleased]\r\n\r\n### web\r\n\r\n- Improve filter drawer.',
    );
    expect(next).toContain(
      '## 2026.12.03.2 — 2026-12-03\r\n\r\n- Shared database pool tuning.',
    );
  });

  test('merges preambles before all component headings and deduplicates repeated component sections', () => {
    const changelog = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      '- Fix migration column type.',
      '',
      '### backend',
      '',
      '- Retry idempotent webhook queue.',
      '',
      '### web',
      '',
      '- Render empty billing state.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      '- Shared billing release setup.',
      '',
      '### backend',
      '',
      '- Add billing webhook endpoint.',
      '',
      '## 2026.12.02.1 — 2026-12-02',
      '',
      '- Older served version.',
      '',
    ].join('\n');
    const returned = returnVersionNotesToUnreleased(changelog, '2026.12.03.1');
    expect(returned).toBe(
      [
        '# Changelog',
        '',
        '## Unreleased',
        '',
        '- Shared billing release setup.',
        '',
        '- Fix migration column type.',
        '',
        '### backend',
        '',
        '- Add billing webhook endpoint.',
        '',
        '- Retry idempotent webhook queue.',
        '',
        '### web',
        '',
        '- Render empty billing state.',
        '',
        '## 2026.12.02.1 — 2026-12-02',
        '',
        '- Older served version.',
        '',
      ].join('\n'),
    );
    expect(returned?.match(/^### backend$/gm)).toHaveLength(1);
    const next = nextVersionNotes(returned ?? '', '2026.12.03.2', {
      ...changedDelivery,
      components: ['backend'],
    });
    expect(next).toContain('## Unreleased\n\n### web\n\n- Render empty billing state.');
    expect(next).toContain('- Shared billing release setup.');
    expect(next).toContain('- Fix migration column type.');
    expect(next).toContain('- Add billing webhook endpoint.');
    expect(next).toContain('- Retry idempotent webhook queue.');
  });

  test('refuses missing, duplicated, placeholder, synthetic stub and dual release-tasks sections', () => {
    const cases = [
      '# Changelog\n\n## 2026.12.02.1 — 2026-12-02\n\n- Older.\n',
      '# Changelog\n\n## 2026.12.03.1 — 2026-12-03\n\n- First copy.\n\n## 2026.12.03.1 — 2026-12-03\n\n- Duplicate.\n',
      '# Changelog\n\n## 2026.12.03.1 — 2026-12-03\n\n- TODO\n',
      '# Changelog\n\n## 2026.12.03.1 — 2026-12-03\n\nPublish selected components: backend, web.\n',
      [
        '# Changelog',
        '',
        '## Unreleased',
        '',
        '- New fix note.',
        '',
        '```release-tasks',
        'delivered: [b]',
        '```',
        '',
        '## 2026.12.03.1 — 2026-12-03',
        '',
        '- Prior feature note.',
        '',
        '```release-tasks',
        'delivered: [a]',
        '```',
        '',
      ].join('\n'),
    ];
    for (const text of cases) {
      expect(canCarryVersionNotes(text, '2026.12.03.1')).toBe(false);
      expect(returnVersionNotesToUnreleased(text, '2026.12.03.1')).toBeNull();
    }
    /* Control: a single release-tasks block in the superseded section carries cleanly. */
    const singleTasks = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      '- Fix migration column type.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      '- Add billing webhook endpoint.',
      '',
      '```release-tasks',
      'delivered: [a]',
      '```',
      '',
    ].join('\n');
    expect(canCarryVersionNotes(singleTasks, '2026.12.03.1')).toBe(true);
    expect(returnVersionNotesToUnreleased(singleTasks, '2026.12.03.1')).toContain(
      '```release-tasks\ndelivered: [a]\n```',
    );
  });

  test('follows CommonMark fence rules: inline triple backticks do not swallow older versions, unclosed fences and duplicate intra-section release-tasks refuse', () => {
    const inlineTripleBackticks = [
      '# Changelog',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      '```bun run deploy``` now preserves notes.',
      '',
      '## 2026.12.02.1 — 2026-12-02',
      '',
      '- Served yesterday.',
      '',
    ].join('\n');
    const returned = returnVersionNotesToUnreleased(
      inlineTripleBackticks,
      '2026.12.03.1',
    );
    expect(returned).toBe(
      [
        '# Changelog',
        '',
        '## Unreleased',
        '',
        '```bun run deploy``` now preserves notes.',
        '',
        '## 2026.12.02.1 — 2026-12-02',
        '',
        '- Served yesterday.',
        '',
      ].join('\n'),
    );
    const next = nextVersionNotes(returned ?? '', '2026.12.03.2', changedDelivery);
    expect(next).toContain('## 2026.12.02.1 — 2026-12-02\n\n- Served yesterday.');
    expect(next).not.toContain('## 2026.12.03.1');

    /* Unclosed code fence must refuse so older versions are never swallowed. */
    const unclosedFence = [
      '# Changelog',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      '```ts',
      'const unfinished = true;',
      '',
      '## 2026.12.02.1 — 2026-12-02',
      '',
      '- Served yesterday.',
      '',
    ].join('\n');
    expect(canCarryVersionNotes(unclosedFence, '2026.12.03.1')).toBe(false);
    expect(returnVersionNotesToUnreleased(unclosedFence, '2026.12.03.1')).toBeNull();

    /* Duplicate release-tasks blocks inside the superseded section itself must refuse. */
    const duplicateInsideTarget = [
      '# Changelog',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      '- Deliver the release.',
      '',
      '```release-tasks',
      'delivered: [a]',
      '```',
      '',
      '```release-tasks',
      'delivered: [b]',
      '```',
      '',
    ].join('\n');
    expect(canCarryVersionNotes(duplicateInsideTarget, '2026.12.03.1')).toBe(false);
    expect(
      returnVersionNotesToUnreleased(duplicateInsideTarget, '2026.12.03.1'),
    ).toBeNull();
  });

  test('keeps clean spacing when Unreleased is the final section with kept components (with or without trailing newline)', () => {
    const withoutTrailingNewline =
      '# Changelog\n\n## Unreleased\n\n### web\n\n- Fix drawer.\n\n## 2026.12.03.1 — 2026-12-03\n\n### backend\n\n- Add webhook.';
    const returnedNoNl = returnVersionNotesToUnreleased(
      withoutTrailingNewline,
      '2026.12.03.1',
    );
    expect(returnedNoNl).not.toBeNull();
    expect(
      nextVersionNotes(returnedNoNl ?? '', '2026.12.03.2', {
        ...changedDelivery,
        components: ['backend'],
      }),
    ).toBe(
      '# Changelog\n\n## Unreleased\n\n### web\n\n- Fix drawer.\n\n## 2026.12.03.2 — 2026-12-03\n\n### backend\n\n- Add webhook.',
    );

    const withTrailingNewline = `${withoutTrailingNewline}\n`;
    const returnedWithNl = returnVersionNotesToUnreleased(
      withTrailingNewline,
      '2026.12.03.1',
    );
    expect(
      nextVersionNotes(returnedWithNl ?? '', '2026.12.03.2', {
        ...changedDelivery,
        components: ['backend'],
      }),
    ).toBe(
      '# Changelog\n\n## Unreleased\n\n### web\n\n- Fix drawer.\n\n## 2026.12.03.2 — 2026-12-03\n\n### backend\n\n- Add webhook.\n',
    );
  });

  test('never concatenates two leading summary paragraphs when carrying unserved notes over a non-empty Unreleased section', () => {
    /* Case 1: Component sections (### backend / ### web) with different summaries — keeps the newer Unreleased summary and merges component bodies. */
    const componentConflict = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      'Fixes sync timeout and preserves migration verification during deployment.',
      '',
      '### backend',
      '',
      '- Increase deployment sync timeout.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      'Adds rich invoice notifications and locale defaults for administration.',
      '',
      '### backend',
      '',
      '- Switch invoice notifications to structured message payloads.',
      '',
      '### web',
      '',
      '- Show notification locale controls in settings.',
      '',
      '## 2026.12.02.1 — 2026-12-02',
      '',
      'Previous served release.',
      '',
    ].join('\n');

    const returnedComponents = returnVersionNotesToUnreleased(
      componentConflict,
      '2026.12.03.1',
    );
    expect(returnedComponents).not.toBeNull();
    const nextComponents = nextVersionNotes(
      returnedComponents ?? '',
      '2026.12.03.2',
      changedDelivery,
    );
    expect(nextComponents).not.toBeNull();
    const sectionNotes = productReleaseNotes(nextComponents ?? '', '2026.12.03.2');
    const split = splitLeadingChangelogSummary(sectionNotes);
    expect(split.summary).toBe(
      'Fixes sync timeout and preserves migration verification during deployment.',
    );
    expect(split.hasExtraLeadingParagraph).toBe(false);
    expect(validateChangelogSummary(split.summary).status).toBe('valid');
    expect(sectionNotes).not.toContain(
      'Adds rich invoice notifications and locale defaults for administration.',
    );
    expect(sectionNotes).toContain(
      '- Switch invoice notifications to structured message payloads.',
    );
    expect(sectionNotes).toContain('- Increase deployment sync timeout.');
    expect(sectionNotes).toContain('- Show notification locale controls in settings.');

    /* Case 2: Keep a Changelog category headings (### Fixed in both) — single summary and deduplicated ### Fixed. */
    const categoryConflict = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      'Fixes deployment retry validation for pending migrations.',
      '',
      '### Fixed',
      '',
      '- Retry pending migration lock checks.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      'Adds billing export and fixes webhook timeout handling.',
      '',
      '### Added',
      '',
      '- Export invoices to CSV.',
      '',
      '### Fixed',
      '',
      '- Bound billing webhook timeout.',
      '',
    ].join('\n');
    const returnedCategories = returnVersionNotesToUnreleased(
      categoryConflict,
      '2026.12.03.1',
    );
    const nextCategories = nextVersionNotes(
      returnedCategories ?? '',
      '2026.12.03.2',
      changedDelivery,
    );
    const categoryNotes = productReleaseNotes(nextCategories ?? '', '2026.12.03.2');
    expect(splitLeadingChangelogSummary(categoryNotes).hasExtraLeadingParagraph).toBe(
      false,
    );
    expect(splitLeadingChangelogSummary(categoryNotes).summary).toBe(
      'Fixes deployment retry validation for pending migrations.',
    );
    expect(categoryNotes.match(/^### Fixed$/gm)).toHaveLength(1);
    expect(categoryNotes).toContain('- Export invoices to CSV.');
    expect(categoryNotes).toContain('- Bound billing webhook timeout.');
    expect(categoryNotes).toContain('- Retry pending migration lock checks.');

    /* Case 3: Summary-only unserved version over flat Unreleased — retains the superseded text as a bullet instead of dropping it. */
    const summaryOnlySuperseded = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      'Fixes deployment verification timeout on first boot.',
      '',
      '- Increase boot probe timeout.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      'Adds billing webhook handler for invoice events.',
      '',
    ].join('\n');
    const returnedSummaryOnly = returnVersionNotesToUnreleased(
      summaryOnlySuperseded,
      '2026.12.03.1',
    );
    const nextSummaryOnly = nextVersionNotes(
      returnedSummaryOnly ?? '',
      '2026.12.03.2',
      changedDelivery,
    );
    const summaryOnlyNotes = productReleaseNotes(nextSummaryOnly ?? '', '2026.12.03.2');
    expect(splitLeadingChangelogSummary(summaryOnlyNotes).summary).toBe(
      'Fixes deployment verification timeout on first boot.',
    );
    expect(splitLeadingChangelogSummary(summaryOnlyNotes).hasExtraLeadingParagraph).toBe(
      false,
    );
    expect(summaryOnlyNotes).toContain(
      '- Adds billing webhook handler for invoice events.',
    );
    expect(summaryOnlyNotes).toContain('- Increase boot probe timeout.');

    /* Case 4: Unreleased without summary (component-only) inherits the unserved version's summary cleanly. */
    const emptyPreambleUnreleased = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      '### web',
      '',
      '- Polish empty state copy.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      'Adds billing webhook handler for invoice events.',
      '',
      '### backend',
      '',
      '- Add billing webhook endpoint.',
      '',
    ].join('\n');
    const returnedInherited = returnVersionNotesToUnreleased(
      emptyPreambleUnreleased,
      '2026.12.03.1',
    );
    const inheritedNotes = productReleaseNotes(
      nextVersionNotes(returnedInherited ?? '', '2026.12.03.2', changedDelivery) ?? '',
      '2026.12.03.2',
    );
    expect(splitLeadingChangelogSummary(inheritedNotes).summary).toBe(
      'Adds billing webhook handler for invoice events.',
    );
    expect(splitLeadingChangelogSummary(inheritedNotes).hasExtraLeadingParagraph).toBe(
      false,
    );

    /* Case 5: HTML comments (single, multiple per line, multiline, unclosed) and release-tasks fences align with summary rules. */
    expect(
      splitLeadingChangelogSummary(
        '<!-- comment -->\n<!-- a --> <!-- b -->\n\nValid summary paragraph here.\n\n<!-- note -->\n\n```release-tasks\ndelivered: [a]\n```\n\n- Bullet item.\n',
      ),
    ).toMatchObject({
      summary: 'Valid summary paragraph here.',
      hasExtraLeadingParagraph: false,
    });
    expect(
      splitLeadingChangelogSummary('<!-- unclosed comment\nstill comment\n'),
    ).toMatchObject({
      summary: null,
      hasExtraLeadingParagraph: false,
    });
    expect(
      splitLeadingChangelogSummary(
        'First summary paragraph here.\n\n```release-tasks\ndelivered: [a]\n```\n\nSecond summary paragraph here.\n\n- Bullet item.\n',
      ),
    ).toMatchObject({
      summary: 'First summary paragraph here.',
      hasExtraLeadingParagraph: true,
    });

    /* Case 6: Plain bullets with two different summaries keep one summary and both bullet lists. */
    const plainBulletConflict = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      'Fixes webhook signature verification on retry.',
      '',
      '- Fix webhook signature header casing.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      'Adds billing webhook handler for invoice events.',
      '',
      '- Add billing webhook endpoint.',
      '',
    ].join('\n');
    const plainMergedNotes = productReleaseNotes(
      nextVersionNotes(
        returnVersionNotesToUnreleased(plainBulletConflict, '2026.12.03.1') ?? '',
        '2026.12.03.2',
        changedDelivery,
      ) ?? '',
      '2026.12.03.2',
    );
    expect(splitLeadingChangelogSummary(plainMergedNotes)).toMatchObject({
      summary: 'Fixes webhook signature verification on retry.',
      hasExtraLeadingParagraph: false,
    });
    expect(plainMergedNotes).toContain('- Add billing webhook endpoint.');
    expect(plainMergedNotes).toContain('- Fix webhook signature header casing.');

    /* Case 7: Summary-only unserved version with trailing release-tasks and leading HTML comment preserves summary, comment and release-tasks over component Unreleased. */
    const summaryWithTasksOverComponents = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      'Fixes migration permissions during server upgrade.',
      '',
      '### backend',
      '',
      '- Grant migration role permissions.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      '<!-- keep-note -->',
      '',
      'Adds billing webhook handler for invoice events.',
      '',
      '```release-tasks',
      'delivered: [a]',
      '```',
      '',
    ].join('\n');
    const carriedTasksNotes = productReleaseNotes(
      nextVersionNotes(
        returnVersionNotesToUnreleased(summaryWithTasksOverComponents, '2026.12.03.1') ??
          '',
        '2026.12.03.2',
        changedDelivery,
      ) ?? '',
      '2026.12.03.2',
    );
    expect(splitLeadingChangelogSummary(carriedTasksNotes)).toMatchObject({
      summary: 'Fixes migration permissions during server upgrade.',
      hasExtraLeadingParagraph: false,
    });
    expect(carriedTasksNotes).toContain('<!-- keep-note -->');
    expect(carriedTasksNotes).toContain(
      '- Adds billing webhook handler for invoice events.',
    );
    expect(carriedTasksNotes).toContain('```release-tasks\ndelivered: [a]\n```');
    expect(carriedTasksNotes).toContain('- Grant migration role permissions.');

    /* Case 8: If Unreleased already has two consecutive prose paragraphs, carrying a bulleted unserved version must NOT hide the extra paragraph behind bullets. */
    const invalidUnreleasedOverBullets = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      'First prose paragraph in Unreleased.',
      '',
      'Second prose paragraph in Unreleased.',
      '',
      '## 2026.12.03.1 — 2026-12-03',
      '',
      'Adds billing webhook handler for invoice events.',
      '',
      '- Add billing webhook endpoint.',
      '',
    ].join('\n');
    const mergedInvalidNotes = productReleaseNotes(
      nextVersionNotes(
        returnVersionNotesToUnreleased(invalidUnreleasedOverBullets, '2026.12.03.1') ??
          '',
        '2026.12.03.2',
        changedDelivery,
      ) ?? '',
      '2026.12.03.2',
    );
    expect(
      splitLeadingChangelogSummary(mergedInvalidNotes).hasExtraLeadingParagraph,
    ).toBe(true);
  });

  test('treats Breaking changes with or without warning emoji as a category heading rather than an unknown component', () => {
    for (const heading of [
      '### Breaking changes',
      '### ⚠ Breaking changes',
      '### ⚠️ Breaking changes',
    ]) {
      const body = `Summary line for release.\n\n### Highlights\n\n- Main change.\n\n${heading}\n\n- Old endpoint removed.\n`;
      const componentSplit = splitComponentParts(body);
      expect(componentSplit.parts).toEqual([]);
      expect(componentSplit.preamble).toBe(body);

      const categorySplit = splitCategoryParts(body);
      expect(categorySplit.parts.map((part) => part.headingLine)).toEqual([
        '### Highlights',
        heading,
      ]);

      const changelog = `# Changelog\n\n## Unreleased\n\n${body}\n${earlier}`;
      const cut = nextVersionNotes(changelog, '2026.12.21.1', {
        ...changedDelivery,
        components: ['api', 'app'],
      });
      expect(cut).not.toBeNull();
      expect(cut).not.toContain('## Unreleased');
      expect(cut).toContain(`## 2026.12.21.1 — 2026-12-21\n\n${body}`);
    }

    /* Negative control: an unselected component heading still stays under Unreleased. */
    const withForeignComponent = [
      '# Changelog',
      '',
      '## Unreleased',
      '',
      'Summary line for release.',
      '',
      '### Breaking changes',
      '',
      '- Old endpoint removed.',
      '',
      '### worker',
      '',
      '- Queue batching updated.',
      '',
      earlier,
    ].join('\n');
    const cut = nextVersionNotes(withForeignComponent, '2026.12.21.1', {
      ...changedDelivery,
      components: ['api', 'app'],
    });
    expect(cut).not.toBeNull();
    expect(cut).toContain('## Unreleased\n\n### worker\n\n- Queue batching updated.');
    const released = productReleaseNotes(cut ?? '', '2026.12.21.1');
    expect(released).toContain('### Breaking changes');
    expect(released).toContain('- Old endpoint removed.');
    expect(released).not.toContain('### worker');
  });
});
