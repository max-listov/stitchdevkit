import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { assertProductReleaseTreeReady } from '../src/product/product-release-preflight.ts';
import type { SupersededVersionState } from '../src/product/product-superseded-projection.ts';
import { prepareProductReleaseVersion } from '../src/product/product-version-preparation.ts';
import { splitLeadingChangelogSummary } from '../src/release/changelog-summary.ts';
import {
  admitEverySource,
  calendarUnit,
  change,
  createNamingRepository,
  now,
  prepare,
} from './release-naming-test-helpers.ts';

const tempRoot = temporaryRoots();
const repository = (version?: string) => createNamingRepository(tempRoot, version);

describe('a release names itself before it is gated', () => {
  test('a retry after a named version that never served is refused before the gate, naming that version and its notes', async () => {
    const { root, origin } = await repository();
    await prepare(root);
    const first = await git(root, 'rev-parse', 'HEAD');
    const notes =
      '# Changelog\n\n## Unreleased\n\nThe value is two now.\n\n- The value is two now.\n\n## 2026.09.24.1 — 2026-09-24\n\nFirst delivery of the fixture.\n\n- First delivery of the fixture.\n';
    await change(root, 'CHANGELOG.md', notes, 'docs: notes');
    await change(root, 'src/index.ts', 'export const value = 2;\n', 'feat: two');
    const named = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['backend'],
    });
    expect(named).toMatchObject({ status: 'bumped', version: '2026.09.24.2' });
    /* Its release stopped before activation; the fix lands on top of the version commit. */
    await change(root, 'src/index.ts', 'export const value = 22;\n', 'fix: two');
    const head = await git(root, 'rev-parse', 'HEAD');
    const tags = await git(root, 'tag', '--list');
    const changelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    const asked: (readonly string[])[] = [];
    const retry = (serving: { known: true; sha: string | null } | { known: false }) =>
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: calendarUnit,
        now,
        invocationComponents: ['backend'],
        serving,
        admitNaming: async (sources) => {
          asked.push(sources);
        },
      });
    const refusal = await retry({ known: true, sha: first }).then(
      () => '',
      (error: Error) => error.message,
    );
    const [line, then, located, ...quoted] = refusal.split('\n');
    expect(line).toBe(
      `product-notes-missing-or-ambiguous: 2026.09.24.3 — "## Unreleased" has no notes for the delivery changed since 2026.09.24.2 (v2026.09.24.2 ${named.sha.slice(0, 12)}); nothing was written. If 2026.09.24.2 never served, move its notes under "## Unreleased"; otherwise describe this release there.`,
    );
    expect(then).toStartWith(
      `This deployment serves ${first.slice(0, 12)}, which does not contain 2026.09.24.2. Components without notes: backend.`,
    );
    expect(located).toBe('Notes of 2026.09.24.2 (CHANGELOG.md lines 3–7):');
    expect(quoted).toEqual(['The value is two now.', '', '- The value is two now.']);
    /* A deployment that serves the named version is told to keep its notes. */
    await expect(retry({ known: true, sha: named.sha })).rejects.toThrow(
      `This deployment serves ${named.sha.slice(0, 12)}, which contains 2026.09.24.2: keep its notes.`,
    );
    /* What naming cannot read about the deployment is said as such. */
    await expect(retry({ known: true, sha: null })).rejects.toThrow(
      'This deployment serves no release yet.',
    );
    await expect(retry({ known: false })).rejects.toThrow(
      'Whether a deployment serves 2026.09.24.2 was not read.',
    );
    await expect(retry({ known: true, sha: 'e'.repeat(40) })).rejects.toThrow(
      'Whether a deployment serves 2026.09.24.2 was not read.',
    );
    /* Nothing was written and the gate was not asked: new notes are a new commit and a new gate. */
    expect(asked).toEqual([]);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(root, 'tag', '--list')).toBe(tags);
    expect(await git(root, 'status', '--porcelain')).toBe('');
    expect(await readFile(path.join(root, 'CHANGELOG.md'), 'utf8')).toBe(changelog);
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(named.sha);
    /* Offline check cannot query the target deployment: carriable superseded notes return superseded instead of blocking devkit-verify on a post-failure fix commit. */
    expect(await assertProductReleaseTreeReady({ root, unit: calendarUnit })).toEqual({
      version: '2026.09.24.2',
      notes: 'superseded',
    });

    /* The control: its notes carried under Unreleased, the check passes and the retry is named with them. */
    await change(root, 'CHANGELOG.md', notes, 'docs: carry the notes of 2026.09.24.2');
    expect(await assertProductReleaseTreeReady({ root, unit: calendarUnit })).toEqual({
      version: '2026.09.24.2',
      notes: 'unreleased',
    });
    const carried = await retry({ known: true, sha: first });
    expect(carried).toMatchObject({ status: 'bumped', version: '2026.09.24.3' });
    const written = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(written).toContain(
      '## 2026.09.24.3 — 2026-09-24\n\nThe value is two now.\n\n- The value is two now.',
    );
    expect(written).not.toContain('Publish selected components');
    expect(asked).toHaveLength(1);
  });
});

describe('automatic carry-forward of proven-unserved release notes', () => {
  test('chains carry-forward across consecutive unserved failures (.2 -> .3 -> .4) without dead sections', async () => {
    const { root } = await repository();
    const initial = await prepare(root);
    await change(
      root,
      'CHANGELOG.md',
      '# Changelog\n\n## Unreleased\n\nAdd billing webhook handler for retries.\n\n- Add billing webhook handler.\n\n## 2026.09.24.1 — 2026-09-24\n\nFirst delivery of the fixture.\n\n- First delivery of the fixture.\n',
      'docs: billing webhook notes',
    );
    await change(root, 'src/index.ts', 'export const value = 2;\n', 'feat: webhook');
    const second = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      serving: { known: true, sha: initial.sha },
      admitNaming: admitEverySource,
    });
    expect(second).toMatchObject({ status: 'bumped', version: '2026.09.24.2' });

    /* Attempt 1 failed before activation; fix lands without editing CHANGELOG.md. */
    await change(root, 'src/index.ts', 'export const value = 3;\n', 'fix: preflight');
    const inspected: { unitId: string; version: string; sha: string }[] = [];
    const third = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      serving: { known: true, sha: initial.sha },
      inspectSuperseded: async (target) => {
        inspected.push(target);
        return { status: 'failed-unserved' };
      },
      admitNaming: admitEverySource,
    });
    expect(third).toMatchObject({
      status: 'bumped',
      version: '2026.09.24.3',
      previousVersion: '2026.09.24.2',
      carriedNotesFrom: '2026.09.24.2',
    });
    expect(inspected).toEqual([
      { unitId: 'fixture-app', version: '2026.09.24.2', sha: second.sha },
    ]);
    const afterThird = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(afterThird).toContain(
      '## 2026.09.24.3 — 2026-09-24\n\nAdd billing webhook handler for retries.\n\n- Add billing webhook handler.',
    );
    expect(afterThird).not.toContain('## 2026.09.24.2');

    /* Attempt 2 also failed at migrate; second fix lands without editing CHANGELOG.md. */
    await change(root, 'src/index.ts', 'export const value = 4;\n', 'fix: migrate');
    const fourth = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      serving: { known: true, sha: initial.sha },
      inspectSuperseded: async () => ({ status: 'failed-unserved' }),
      admitNaming: admitEverySource,
    });
    expect(fourth).toMatchObject({
      status: 'bumped',
      version: '2026.09.24.4',
      previousVersion: '2026.09.24.3',
      carriedNotesFrom: '2026.09.24.3',
    });
    const afterFourth = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(afterFourth).toContain(
      '## 2026.09.24.4 — 2026-09-24\n\nAdd billing webhook handler for retries.\n\n- Add billing webhook handler.',
    );
    expect(afterFourth).not.toContain('## 2026.09.24.2');
    expect(afterFourth).not.toContain('## 2026.09.24.3');
    expect(afterFourth).toContain('## 2026.09.24.1 — 2026-09-24');
  });

  test('carries unserved notes when expanding or switching selected components or adding a fix bullet, while leaving manual edits untouched', async () => {
    const optionalSummaryUnit: Parameters<
      typeof prepareProductReleaseVersion
    >[0]['unit'] = {
      ...calendarUnit,
      summaryPolicy: 'optional',
    };
    const setup = async () => {
      const { root } = await repository();
      const initial = await prepare(root);
      await change(
        root,
        'CHANGELOG.md',
        '# Changelog\n\n## Unreleased\n\n### backend\n\n- Add billing endpoint.\n\n### web\n\n- Add billing page.\n\n## 2026.09.24.1 — 2026-09-24\n\nFirst delivery of the fixture.\n\n- First delivery of the fixture.\n',
        'docs: component notes',
      );
      await change(root, 'src/index.ts', 'export const value = 2;\n', 'feat: backend');
      const second = await prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: optionalSummaryUnit,
        now,
        invocationComponents: ['backend'],
        serving: { known: true, sha: initial.sha },
        admitNaming: admitEverySource,
      });
      expect(second).toMatchObject({ status: 'bumped', version: '2026.09.24.2' });
      return { root, initial };
    };

    /* Case 1: retry expands components from ['backend'] to ['backend', 'web'] — carries ### backend too. */
    const expanded = await setup();
    await change(expanded.root, 'src/index.ts', 'export const value = 3;\n', 'fix: both');
    const namedExpanded = await prepareProductReleaseVersion({
      repositoryRoot: expanded.root,
      branch: 'main',
      unit: optionalSummaryUnit,
      now,
      invocationComponents: ['backend', 'web'],
      serving: { known: true, sha: expanded.initial.sha },
      inspectSuperseded: async () => ({ status: 'failed-unserved' }),
      admitNaming: admitEverySource,
    });
    expect(namedExpanded).toMatchObject({
      status: 'bumped',
      version: '2026.09.24.3',
      carriedNotesFrom: '2026.09.24.2',
    });
    const expandedNotes = await readFile(
      path.join(expanded.root, 'CHANGELOG.md'),
      'utf8',
    );
    expect(expandedNotes).not.toContain('## 2026.09.24.2');
    expect(expandedNotes).toContain('### backend\n\n- Add billing endpoint.');
    expect(expandedNotes).toContain('### web\n\n- Add billing page.');

    /* Case 2: retry switches to ['web'] only — restores ### backend into ## Unreleased so it is not stranded. */
    const switched = await setup();
    await change(switched.root, 'src/index.ts', 'export const value = 3;\n', 'fix: web');
    const namedSwitched = await prepareProductReleaseVersion({
      repositoryRoot: switched.root,
      branch: 'main',
      unit: optionalSummaryUnit,
      now,
      invocationComponents: ['web'],
      serving: { known: true, sha: switched.initial.sha },
      inspectSuperseded: async () => ({ status: 'failed-unserved' }),
      admitNaming: admitEverySource,
    });
    expect(namedSwitched).toMatchObject({
      status: 'bumped',
      version: '2026.09.24.3',
      carriedNotesFrom: '2026.09.24.2',
    });
    const switchedNotes = await readFile(
      path.join(switched.root, 'CHANGELOG.md'),
      'utf8',
    );
    expect(switchedNotes).not.toContain('## 2026.09.24.2');
    expect(switchedNotes).toContain(
      '## Unreleased\n\n### backend\n\n- Add billing endpoint.',
    );
    expect(switchedNotes).toContain(
      '## 2026.09.24.3 — 2026-09-24\n\n### web\n\n- Add billing page.',
    );

    /* Case 3: operator added a 1-line fix bullet under ## Unreleased — merges both into .3 and drops dead .2. */
    const withFixNote = await setup();
    const prior = await readFile(path.join(withFixNote.root, 'CHANGELOG.md'), 'utf8');
    await change(
      withFixNote.root,
      'CHANGELOG.md',
      prior.replace(
        '## Unreleased\n\n',
        '## Unreleased\n\n- Fix migration ordering.\n\n',
      ),
      'docs: fix note',
    );
    await change(
      withFixNote.root,
      'src/index.ts',
      'export const value = 3;\n',
      'fix: mig',
    );
    const namedMerged = await prepareProductReleaseVersion({
      repositoryRoot: withFixNote.root,
      branch: 'main',
      unit: optionalSummaryUnit,
      now,
      invocationComponents: ['backend'],
      serving: { known: true, sha: withFixNote.initial.sha },
      inspectSuperseded: async () => ({ status: 'failed-unserved' }),
      admitNaming: admitEverySource,
    });
    expect(namedMerged).toMatchObject({
      status: 'bumped',
      version: '2026.09.24.3',
      carriedNotesFrom: '2026.09.24.2',
    });
    const mergedNotes = await readFile(
      path.join(withFixNote.root, 'CHANGELOG.md'),
      'utf8',
    );
    expect(mergedNotes).not.toContain('## 2026.09.24.2');
    expect(mergedNotes).toContain('- Fix migration ordering.');
    expect(mergedNotes).toContain('### backend\n\n- Add billing endpoint.');
    expect(mergedNotes).toContain('## Unreleased\n\n### web\n\n- Add billing page.');

    /* Case 4 (negative control): operator manually edited ## 2026.09.24.2 — never overwritten or inspected. */
    const manual = await setup();
    await change(
      manual.root,
      'CHANGELOG.md',
      '# Changelog\n\n## Unreleased\n\n### backend\n\n- Add billing endpoint.\n\n### web\n\n- Add billing page.\n\n## 2026.09.24.2 — 2026-09-24\n\nThis attempt stopped before activation.\n\n## 2026.09.24.1 — 2026-09-24\n\nFirst delivery of the fixture.\n\n- First delivery of the fixture.\n',
      'docs: manual return',
    );
    await change(manual.root, 'src/index.ts', 'export const value = 3;\n', 'fix: manual');
    let manualCalls = 0;
    const namedManual = await prepareProductReleaseVersion({
      repositoryRoot: manual.root,
      branch: 'main',
      unit: optionalSummaryUnit,
      now,
      invocationComponents: ['backend'],
      serving: { known: true, sha: manual.initial.sha },
      inspectSuperseded: async () => {
        manualCalls += 1;
        return { status: 'failed-unserved' };
      },
      admitNaming: admitEverySource,
    });
    expect(manualCalls).toBe(0);
    expect(namedManual).toMatchObject({ status: 'bumped', version: '2026.09.24.3' });
    expect('carriedNotesFrom' in namedManual).toBe(false);
    expect(await readFile(path.join(manual.root, 'CHANGELOG.md'), 'utf8')).toContain(
      '## 2026.09.24.2 — 2026-09-24\n\nThis attempt stopped before activation.',
    );
  });

  test('refuses fail-closed without writing or asking the gate whenever unserved failure is not proven', async () => {
    const optionalSummaryUnit: Parameters<
      typeof prepareProductReleaseVersion
    >[0]['unit'] = {
      ...calendarUnit,
      summaryPolicy: 'optional',
    };
    const { root } = await repository();
    const initial = await prepare(root);
    await change(
      root,
      'CHANGELOG.md',
      '# Changelog\n\n## Unreleased\n\n### web\n\n- Web billing panel.\n\n## 2026.09.24.1 — 2026-09-24\n\nFirst delivery of the fixture.\n\n- First delivery of the fixture.\n',
      'docs: web notes',
    );
    await change(root, 'src/index.ts', 'export const value = 2;\n', 'feat: web');
    const second = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: optionalSummaryUnit,
      now,
      invocationComponents: ['web'],
      serving: { known: true, sha: initial.sha },
      admitNaming: admitEverySource,
    });
    await change(root, 'src/index.ts', 'export const value = 3;\n', 'fix: retry');
    const head = await git(root, 'rev-parse', 'HEAD');
    const asked: (readonly string[])[] = [];
    let inspectCalls = 0;

    /* Serving contains .2: zero node inspection calls on the happy path. */
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: optionalSummaryUnit,
        now,
        invocationComponents: ['web'],
        serving: { known: true, sha: second.sha },
        inspectSuperseded: async () => {
          inspectCalls += 1;
          return { status: 'failed-unserved' };
        },
        admitNaming: async (sources) => {
          asked.push(sources);
        },
      }),
    ).rejects.toThrow('contains 2026.09.24.2: keep its notes.');
    expect(inspectCalls).toBe(0);

    /* Serving unknown (actions mode): zero node inspection calls, fail-closed. */
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: optionalSummaryUnit,
        now,
        invocationComponents: ['web'],
        serving: { known: false },
        inspectSuperseded: async () => {
          inspectCalls += 1;
          return { status: 'failed-unserved' };
        },
        admitNaming: async (sources) => {
          asked.push(sources);
        },
      }),
    ).rejects.toThrow('Whether a deployment serves 2026.09.24.2 was not read.');
    expect(inspectCalls).toBe(0);

    /* Every non-failed-unserved deployment verdict refuses with truthful reason. */
    const refusalCases: [SupersededVersionState, string][] = [
      [{ status: 'verified' }, 'was previously verified on this deployment'],
      [{ status: 'running' }, 'has an active release attempt'],
      [{ status: 'not-attempted' }, 'has no failed release attempt'],
      [{ status: 'unknown', detail: 'ssh down' }, 'could not be proven'],
    ];
    for (const [verdict, expectedText] of refusalCases) {
      await expect(
        prepareProductReleaseVersion({
          repositoryRoot: root,
          branch: 'main',
          unit: optionalSummaryUnit,
          now,
          invocationComponents: ['web'],
          serving: { known: true, sha: initial.sha },
          inspectSuperseded: async () => verdict,
          admitNaming: async (sources) => {
            asked.push(sources);
          },
        }),
      ).rejects.toThrow(expectedText);
    }

    /* Even if .2 failed-unserved, carrying its ### web notes still refuses a ['backend'] release lacking backend notes. */
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: optionalSummaryUnit,
        now,
        invocationComponents: ['backend'],
        serving: { known: true, sha: initial.sha },
        inspectSuperseded: async () => ({ status: 'failed-unserved' }),
        admitNaming: async (sources) => {
          asked.push(sources);
        },
      }),
    ).rejects.toThrow('Components without notes: backend.');

    expect(asked).toEqual([]);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  test('carries unserved notes with required summaryPolicy without producing two summary paragraphs, and refuses duplicate summary paragraphs in preflight before commit/tag', async () => {
    const { root } = await repository();
    const initial = await prepare(root);
    await change(
      root,
      'CHANGELOG.md',
      [
        '# Changelog',
        '',
        '## Unreleased',
        '',
        'Adds structured notification formatting and default locale settings.',
        '',
        '### backend',
        '',
        '- Deliver structured notification payloads.',
        '',
        '### web',
        '',
        '- Display locale preferences in notification settings.',
        '',
        '## 2026.09.24.1 — 2026-09-24',
        '',
        'First delivery of the fixture.',
        '',
        '- First delivery of the fixture.',
        '',
      ].join('\n'),
      'docs: initial feature notes',
    );
    await change(
      root,
      'src/index.ts',
      'export const value = 2;\n',
      'feat: notifications',
    );
    const firstAttempt = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      serving: { known: true, sha: initial.sha },
      admitNaming: admitEverySource,
    });
    expect(firstAttempt).toMatchObject({ status: 'bumped', version: '2026.09.24.2' });

    /* First attempt failed before activation; fix commit adds a new Unreleased section with its own required summary. */
    const afterFirstChangelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    const withFixNotes = afterFirstChangelog.replace(
      '## 2026.09.24.2',
      [
        '## Unreleased',
        '',
        'Fixes deployment sync timeout and confirms migration safety.',
        '',
        '### backend',
        '',
        '- Confirm migration safety during server upgrade.',
        '',
        '## 2026.09.24.2',
      ].join('\n'),
    );
    await change(root, 'CHANGELOG.md', withFixNotes, 'docs: fix notes');
    await change(root, 'src/index.ts', 'export const value = 3;\n', 'fix: sync timeout');

    expect(await assertProductReleaseTreeReady({ root, unit: calendarUnit })).toEqual({
      version: '2026.09.24.2',
      notes: 'unreleased',
    });

    const retryAttempt = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      serving: { known: true, sha: initial.sha },
      inspectSuperseded: async () => ({ status: 'failed-unserved' }),
      admitNaming: admitEverySource,
    });
    expect(retryAttempt).toMatchObject({
      status: 'bumped',
      version: '2026.09.24.3',
      previousVersion: '2026.09.24.2',
      carriedNotesFrom: '2026.09.24.2',
    });

    const written = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(written).not.toContain('## 2026.09.24.2');
    const sectionBody =
      written.split('## 2026.09.24.3 — 2026-09-24\n')[1]?.split('\n## 2026.09.24.1')[0] ??
      '';
    const split = splitLeadingChangelogSummary(sectionBody);
    expect(split.summary).toBe(
      'Fixes deployment sync timeout and confirms migration safety.',
    );
    expect(split.hasExtraLeadingParagraph).toBe(false);
    expect(written).toContain('- Deliver structured notification payloads.');
    expect(written).toContain('- Confirm migration safety during server upgrade.');
    expect(written).toContain('- Display locale preferences in notification settings.');

    /* Negative control: two consecutive leading summary paragraphs in Unreleased are refused BEFORE admitNaming, commit and tag — including during carry-forward over a bulleted failed-unserved version. */
    const withTwoSummaries = written.replace(
      '## 2026.09.24.3',
      [
        '## Unreleased',
        '',
        'First summary paragraph under Unreleased.',
        '',
        'Second summary paragraph under Unreleased.',
        '',
        '### backend',
        '',
        '- Extra fix.',
        '',
        '## 2026.09.24.3',
      ].join('\n'),
    );
    await change(root, 'CHANGELOG.md', withTwoSummaries, 'docs: two summaries');
    await change(root, 'src/index.ts', 'export const value = 4;\n', 'fix: extra');
    const headBeforeRefusal = await git(root, 'rev-parse', 'HEAD');
    const tagsBeforeRefusal = await git(root, 'tag', '--list');
    const askedOnRefusal: (readonly string[])[] = [];

    await expect(
      assertProductReleaseTreeReady({ root, unit: calendarUnit }),
    ).rejects.toMatchObject({ code: 'release-content-summary-invalid' });
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: calendarUnit,
        now,
        serving: { known: true, sha: initial.sha },
        inspectSuperseded: async () => ({ status: 'failed-unserved' }),
        admitNaming: async (sources) => {
          askedOnRefusal.push(sources);
        },
      }),
    ).rejects.toMatchObject({ code: 'release-content-summary-invalid' });
    expect(askedOnRefusal).toEqual([]);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(headBeforeRefusal);
    expect(await git(root, 'tag', '--list')).toBe(tagsBeforeRefusal);
    expect(await git(root, 'status', '--porcelain')).toBe('');

    /* Positive control: summaryPolicy: 'optional' still accepts two leading prose paragraphs. */
    const optionalUnit: Parameters<typeof prepareProductReleaseVersion>[0]['unit'] = {
      ...calendarUnit,
      summaryPolicy: 'optional',
    };
    expect(await assertProductReleaseTreeReady({ root, unit: optionalUnit })).toEqual({
      version: '2026.09.24.3',
      notes: 'unreleased',
    });
    const optionalResult = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      unit: optionalUnit,
      now,
      serving: { known: true, sha: retryAttempt.sha },
      admitNaming: admitEverySource,
    });
    expect(optionalResult).toMatchObject({ status: 'bumped', version: '2026.09.24.4' });
  });
});
