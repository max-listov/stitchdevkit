import { FENCE, frontmatterOf } from './backlog-contract-corpus.ts';
import {
  duplicatedKeys,
  headerFindings,
  headerShape,
  quotedFrontmatter,
  unquotedHeaderLine,
} from './backlog-contract-header.ts';
import { type FileScan, reportOnRecord } from './backlog-file-scan.ts';
import { isReplacedTaskField } from './task-header-fields.ts';

/**
 * A key written twice is valid YAML, so the unparseable check is silent
 * about it by construction — and it is worse than a hidden line. This
 * file reads some fields with a regular expression and others with the
 * parser, and the two disagree on which duplicate wins: `String.match`
 * takes the first, YAML takes the last. Measured on one file, the two
 * readers returned different days. Every reader stays internally
 * consistent, so a gate can be green on a value nothing else reads.
 *
 * Refused rather than resolved: choosing a side would settle silently
 * which of the two the author meant, and the author is the only one who
 * knows. A consumer lost a file to this — their script reported it
 * processed and it had answered from the other copy.
 */
export function inspectDuplicateKeys(scan: FileScan): void {
  for (const key of duplicatedKeys(scan.frontmatter)) {
    scan.findings.push({
      file: scan.file,
      line: 1,
      token: key,
      reason: 'duplicate-frontmatter-key',
      hint: `${key} is written more than once. This is valid YAML, so nothing refuses it, and readers disagree about which one counts: a regular expression takes the first and a parser takes the last. Which is meant is the author's to say`,
      repairable: false,
    });
  }
}

/**
 * Form, decided by the parser rather than by taste, and applied wherever
 * a header is written. A document is not a task to have one spelling.
 */
export function inspectRedundantQuotes(scan: FileScan): void {
  const { lines } = scan;
  const headerEnd = FENCE.test(lines[0] ?? '')
    ? lines.findIndex((line, index) => index > 0 && FENCE.test(line))
    : -1;
  for (let index = 1; index < headerEnd; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const plain = unquotedHeaderLine(line);
    if (plain === null) continue;
    lines[index] = plain;
    scan.changed = true;
    reportOnRecord(scan, {
      file: scan.file,
      line: index + 1,
      token: /^[ \t]*(?:- )?([A-Za-z][\w-]*):/.exec(line)?.[1] ?? line.trim(),
      reason: 'redundant-quotes',
      hint: 'the quotes around this value carry nothing: the parser reads the plain form back as the same string, and one value written two ways is one value a reader has to compare by eye. `--write` removes them, and leaves every value whose quotes the parser does need',
      repairable: true,
    });
  }
}

/**
 * A duplicated key is checked first and stops this one, because
 * reordering fields keyed by name would silently drop one of the two
 * copies — a repair that resolves the very question the check above
 * refuses to answer.
 */
export function inspectHeaderShape(scan: FileScan): void {
  if (!scan.isTask || duplicatedKeys(scan.frontmatter).length > 0) return;
  const { file, lines, settings } = scan;
  const header = headerFindings({
    file,
    frontmatter: frontmatterOf(lines.join('\n')),
    declared: headerShape(settings.fieldOrder, settings.referenceFields),
    referenceFields: settings.referenceFields,
    closedRecord: scan.inClosedRecord,
  });
  // Ordering and empty references change presentation only. Their candidate
  // repairs remain available to an explicit writeStages declaration, while
  // immutable history is named without requiring a forbidden default write.
  for (const finding of header.findings) reportOnRecord(scan, { file, ...finding });
  /*
   * A field nobody declared, inside a record nobody may rewrite.
   *
   * It is the same shape as a reference in a closed record, and it reached
   * this lane far later, through the cost of not being here: four
   * repositories in one fleet had widened their header order in their own passport,
   * and three of those four widenings protected nothing that could still be
   * written — every occurrence sat in `done/`. The declaration is what the
   * fleet reads as its shared shape, so each of those was a local dialect
   * bought to make peace with history, and the alternative on offer was
   * deleting sentences out of closed records. Named here, both go away:
   * history keeps its words, the contract keeps its teeth while a task is
   * open, and the shared shape stops drifting one passport at a time.
   */
  for (const finding of header.undeclared) {
    /* An open task is told by its statement check; a closed or a frozen one keeps what it has. */
    if (isReplacedTaskField(finding.token)) continue;
    reportOnRecord(scan, { file, ...finding });
  }
  if (header.repaired !== null) {
    lines.splice(1, scan.frontmatter.split('\n').length, ...header.repaired);
    scan.changed = true;
  }
}

/** The quoting repair runs before the parser is asked whether the block is YAML. */
export function inspectFrontmatterSyntax(scan: FileScan): void {
  const { file, lines, frontmatter } = scan;
  try {
    Bun.YAML.parse(frontmatter);
  } catch (error) {
    const quoted = quotedFrontmatter(frontmatter);
    if (quoted !== null) {
      lines.splice(0, frontmatter.split('\n').length + 1, '---', ...quoted.split('\n'));
      scan.changed = true;
    }
    scan.findings.push({
      file,
      line: 1,
      token: '',
      reason: 'frontmatter-unparseable',
      hint:
        quoted === null
          ? `The frontmatter is not YAML, so this file is invisible to everything that reads frontmatter with a parser, including the page that collects what is waiting on the owner: ${
              error instanceof Error ? error.message.split('\n')[0] : String(error)
            }`
          : 'The frontmatter is not YAML — a value carries an unquoted colon — so this file is invisible to everything that reads frontmatter with a parser, including the page that collects what is waiting on the owner. Quoting the value makes the same bytes readable',
      repairable: quoted !== null,
    });
  }
}
