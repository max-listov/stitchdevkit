import { splitFrontmatter } from '../../src/frontmatter.ts';
import { readTaskWaitingOn } from './task-waiting-on.ts';

/** A file with an invalid wait cannot be republished by an unrelated edit. */
export function assertTaskWaitingOnDocument(text: string, file: string): void {
  const split = splitFrontmatter(text);
  if (split.status === 'unclosed')
    throw new Error(`${file}: document-frontmatter-unclosed`);
  if (split.status !== 'present') return;
  assertTaskWaitingOnFrontmatter(split.header, file);
}

/** Admission of the header bytes used by both direct writers and fenced documents. */
export function assertTaskWaitingOnFrontmatter(frontmatter: string, file: string): void {
  const result = readTaskWaitingOn(frontmatter);
  if (result.status !== 'invalid') return;
  const issues = [...result.errors, ...result.rejected.flatMap((entry) => entry.issues)];
  throw new Error(
    issues
      .map(
        (issue) =>
          `${file}:${issue.line + 1}:${issue.column} ${issue.reason} ${issue.path.join('.')}: ${issue.message}`,
      )
      .join('\n'),
  );
}
