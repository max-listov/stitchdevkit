import { expect, test } from 'bun:test';
import { suggestNextCommand } from '../src/cli/errors.ts';
import { failedReleaseResult, formatReleaseResult } from '../src/release/result.ts';

/*
 * `devkit deploy` refused a release without a summary paragraph and ended with
 * `Next: devkit deploy --help`, which says nothing about notes. A refusal about the notes is fixed
 * in the changelog, and `devkit check` judges the tree's notes the way the deploy does, in seconds.
 */
test('a refusal about the release notes points at the check that judges them', () => {
  for (const refusal of [
    'release-content-summary-missing: web 2026.12.11.3: add a plain-text summary paragraph',
    'release-content-summary-invalid: web 2026.12.11.3: summary-too-long: …',
    'release-content-notes-not-declared: web 2026.12.11.3: CHANGELOG.md has no "## 2026.12.11.3" section',
    'product-notes-missing-or-ambiguous: 2026.12.11.3',
    'product-notes-must-describe-the-release: 2026.12.11.3: "## 2026.12.11.3" holds only a placeholder',
  ])
    expect(suggestNextCommand('deploy', new Error(refusal))).toBe('devkit check');
  expect(suggestNextCommand('deploy', new Error('verification-failed: web'))).toBe(
    'devkit rollback',
  );
  expect(suggestNextCommand('deploy', new Error('release-tag-moved: v1'))).toBe(
    'devkit deploy --help',
  );
});

/*
 * The deploy prints a failed result through `formatReleaseResult`, which read the failure's `kind`
 * (always `command`) as the refusal's code: every refusal there ended in `devkit deploy --help`,
 * the component selection's own commands included.
 */
test('a failed deploy names the next command of its refusal', () => {
  const next = (message: string) =>
    formatReleaseResult(
      failedReleaseResult({
        command: 'deploy',
        sha: 'a'.repeat(40),
        transport: 'direct',
        startedAt: new Date(),
        error: new Error(message),
      }),
    )
      .split('\n')
      .find((line) => line.startsWith('Next: '));
  expect(
    next(
      'release-content-summary-missing: web 2026.12.11.3: add a plain-text summary paragraph',
    ),
  ).toBe('Next: devkit check');
  expect(next('component-selection-refused: unknown-target: web')).toBe(
    'Next: devkit explain',
  );
  expect(next('release-tag-moved: v1')).toBe('Next: devkit deploy --help');
});
