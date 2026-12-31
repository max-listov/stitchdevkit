import { frontmatterHeader } from '../../src/frontmatter.ts';
import { quotedFrontmatter } from './backlog-contract-header.ts';
import { lineOutOfOrder } from './document-header-order.ts';
import type { DocumentHeaderFinding } from './document-header-schema.ts';
import { readMarkdownTargets } from './document-media-files.ts';
import { parseTaskHeader } from './task-header.ts';

/** What stops a header from being read, with its line in the file; `null` for one that is YAML. */
function headerProblem(header: string): Omit<DocumentHeaderFinding, 'file'> | null {
  let reason: string;
  try {
    Bun.YAML.parse(header);
    return null;
  } catch (error) {
    reason =
      (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
  }
  /* The header starts on the second line of the file. */
  const lines = header.split('\n');
  const quoted = quotedFrontmatter(header)?.split('\n');
  const at = quoted?.findIndex((line, index) => line !== lines[index]) ?? -1;
  /* A list or a mapping that never closes is mended by its bracket, not by quotes. */
  if (at !== -1 && !/:\s+[[{]/.test(lines[at] ?? ''))
    return {
      line: at + 2,
      message: `the header is not YAML, so nothing that reads its fields can read this file: put the value in quotes, ${quoted?.[at]}`,
    };
  const [error] = parseTaskHeader(header).document.errors;
  const before = error === undefined ? '' : header.slice(0, error.pos[0]);
  return {
    line: before.split('\n').length + 1,
    message: `the header is not YAML, so nothing that reads its fields can read this file: ${reason}`,
  };
}

/** The documents and tasks whose header cannot be read, or stands in another order than every other one. */
export async function inspectDocumentHeaders(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}): Promise<DocumentHeaderFinding[]> {
  return (await readMarkdownTargets(input)).flatMap(({ file, content }) => {
    const header = frontmatterHeader(content);
    if (header === null) return [];
    const problem = headerProblem(header);
    if (problem !== null) return [{ file, ...problem }];
    const line = lineOutOfOrder(content);
    return line === null
      ? []
      : [
          {
            file,
            line,
            message: `title stands first in a header, description second and id last: run \`devkit doc order ${file} --write\``,
          },
        ];
  });
}

export const formatDocumentHeaderFinding = (finding: DocumentHeaderFinding): string =>
  `${finding.file}:${finding.line} ${finding.message}`;
