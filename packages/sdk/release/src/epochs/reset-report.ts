import type { ResetOutcome, ResetPreview } from './baseline-contract.ts';

const ACTION_WIDTH = 9;

/** After a reset that is not `complete` the files are in a state only a new preview shows; the old digest is spent. */
export const RE_PREVIEW_ADVICE =
  'some files may be reset: run `epoch open --reset` without --confirm for a new preview; do not repeat the same --confirm';

/** What a reset would do, listed in full so the operator confirms the exact files. */
export function describeResetPreview(preview: ResetPreview): string {
  const lines = [
    `reset would change ${preview.files.filter((file) => file.action !== 'read-only').length} files:`,
  ];
  for (const file of preview.files)
    lines.push(
      `  ${file.action.padEnd(ACTION_WIDTH)} ${file.path} (${file.bytes} bytes, ${file.origin})`,
    );
  if (preview.untouched.length > 0)
    lines.push(
      'beside them, named by no declaration and left alone:',
      ...preview.untouched.map((file) => `  ${file}`),
    );
  for (const entry of preview.blocked)
    lines.push(`BLOCKED ${entry.path} (${entry.origin}): ${entry.reason}`);
  if (preview.blocked.length > 0)
    lines.push('a reset is refused while any file is blocked');
  for (const entry of preview.unavailable)
    lines.push(`not listed: ${entry.origin}: ${entry.reason}`);
  lines.push(`digest ${preview.digest}`);
  return lines.join('\n');
}

/** The outcome of a reset; every operation and check that did not go through is named. */
export function describeResetOutcome(outcome: ResetOutcome): string {
  const lines = [`reset ${outcome.status} (digest ${outcome.digest})`];
  for (const file of outcome.files)
    if (!file.verified || file.done === 'failed' || file.done === 'not-attempted')
      lines.push(`  ${file.path}: ${file.done}${file.detail ? `, ${file.detail}` : ''}`);
  for (const check of outcome.checks)
    if (!check.ok)
      lines.push(
        `  check ${check.subject} failed${check.detail ? `: ${check.detail}` : ''}`,
      );
  if (outcome.status !== 'complete') lines.push(RE_PREVIEW_ADVICE);
  return lines.join('\n');
}
