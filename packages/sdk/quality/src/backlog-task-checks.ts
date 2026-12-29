import type { BacklogFinding } from './backlog-contract-schema.ts';
import { readTaskCard } from './task-card.ts';

/** A run nobody can read is waited for by nobody: its task would stand in work for good. */
export function inspectTaskChecks(file: string, text: string): BacklogFinding[] {
  if (!text.includes('\nchecked-by:')) return [];
  return readTaskCard({ file, text, vocabulary: null })
    .errors.filter(({ field }) => field === 'checked-by')
    .map(({ line, message }) => ({
      file,
      line,
      token: 'checked-by',
      reason: 'task-check-invalid',
      hint: `${message}; \`devkit task check\` writes it`,
      repairable: false,
    }));
}
