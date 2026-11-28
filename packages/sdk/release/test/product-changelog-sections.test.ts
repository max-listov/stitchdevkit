import { describe, expect, test } from 'bun:test';
import {
  hasUnreleasedNotes,
  nextVersionNotes,
  releaseNotesMissing,
  returnedVersionNotes,
  type SupersededVersion,
} from '../src/product/product-changelog.ts';
import { RELEASE_PROGRESS_TEXT_MAX } from '../src/progress/progress-contract.ts';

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
      'Whether a deployment serves 2026.10.21.5 was not read. Components without notes: backend. Then commit, run `devkit-verify --gate .` on that commit and deploy again.',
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
});
