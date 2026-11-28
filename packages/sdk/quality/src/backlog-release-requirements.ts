import { frontmatterOf } from './backlog-contract-corpus.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { readReleaseRequirements } from './release-requirements.ts';

/** Adapt the portable reader's YAML positions to Markdown task positions. */
export function inspectReleaseRequirements(file: string, text: string): BacklogFinding[] {
  const result = readReleaseRequirements(frontmatterOf(text));
  if (result.status !== 'invalid') return [];
  return result.issues.map((issue) => ({
    file,
    line: issue.line + 1,
    token: issue.field,
    reason: issue.reason,
    hint: issue.message,
    repairable: false,
  }));
}
