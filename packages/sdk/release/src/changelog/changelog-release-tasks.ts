import { isNode, LineCounter, parseDocument } from 'yaml';
import type { ChangelogIssue, ReleaseTasks } from '../release/changelog-contract.ts';
import { ReleaseTasksSchema } from '../release/changelog-contract.ts';
import { ChangelogReadError } from './changelog-error.ts';

/** Positions refer to the complete Markdown input, including the opening fence. */
export function readReleaseTasks(
  text: string,
  version: string,
  openingLine: number,
): ReleaseTasks {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, {
    version: '1.2',
    lineCounter,
    prettyErrors: false,
    uniqueKeys: true,
    stringKeys: true,
  });
  const syntaxIssues: ChangelogIssue[] = [...document.errors, ...document.warnings].map(
    (error) => {
      const position = lineCounter.linePos(error.pos[0]);
      return {
        reason:
          error.code === 'DUPLICATE_KEY'
            ? 'duplicate-release-tasks-field'
            : 'invalid-release-tasks-yaml',
        version,
        line: openingLine + position.line,
        column: position.col,
        field: 'release-tasks',
        message: error.message,
      };
    },
  );
  if (syntaxIssues.length > 0) throw new ChangelogReadError(syntaxIssues);

  let raw: unknown;
  try {
    raw = document.toJS({ maxAliasCount: 100 });
  } catch {
    throw new ChangelogReadError([
      {
        reason: 'invalid-release-tasks-yaml',
        version,
        line: openingLine + 1,
        column: 1,
        field: 'release-tasks',
        message: 'YAML conversion failed or exceeded its alias limit',
      },
    ]);
  }
  const parsed = ReleaseTasksSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new ChangelogReadError(
    parsed.error.issues.flatMap((issue) => {
      const paths =
        issue.code === 'unrecognized_keys'
          ? issue.keys.map((key) => [...issue.path, key])
          : [issue.path];
      return paths.map((field) => {
        const node = document.getIn(field, true);
        const parent = document.getIn(field.slice(0, -1), true);
        const offset = isNode(node)
          ? node.range?.[0]
          : isNode(parent)
            ? parent.range?.[0]
            : undefined;
        const position = lineCounter.linePos(offset ?? 0);
        return {
          reason: 'invalid-release-tasks',
          version,
          line: openingLine + position.line,
          column: position.col,
          field: field.map(String).join('.'),
          message: issue.message,
        };
      });
    }),
  );
}
