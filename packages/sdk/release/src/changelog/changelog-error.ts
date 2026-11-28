import type { ChangelogIssue } from '../release/changelog-contract.ts';

export class ChangelogReadError extends Error {
  constructor(readonly issues: readonly ChangelogIssue[]) {
    super(
      issues
        .map(
          (issue) =>
            `${issue.reason} at ${issue.line}:${issue.column}${issue.version ? ` (${issue.version})` : ''}${issue.field ? ` ${issue.field}` : ''}: ${issue.message}`,
        )
        .join('\n'),
    );
    this.name = 'ChangelogReadError';
  }
}
