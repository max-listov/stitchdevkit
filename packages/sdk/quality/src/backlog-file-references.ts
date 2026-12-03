import { isDeepStrictEqual } from 'node:util';
import { proseMask } from '../../src/markdown-fence.ts';
import { FENCE, frontmatterOf } from './backlog-contract-corpus.ts';
import {
  inspectLinks,
  inspectReferenceSlot,
  referenceSlots,
} from './backlog-contract-references.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import type { FileScan } from './backlog-file-scan.ts';
import { readTaskRelations, type TaskRelation } from './task-relations.ts';

function parseHeaderMapping(header: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = Bun.YAML.parse(header);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed))
      : null;
  } catch {
    /* tolerates: malformed frontmatter YAML is diagnosed by the header validator; skip relation disambiguation. */
    return null;
  }
}

function localCollidingTaskName(repairedRef: string, scan: FileScan): string | null {
  const separator = repairedRef.indexOf(':');
  if (separator === -1) return repairedRef;
  const key = repairedRef.slice(0, separator);
  const name = repairedRef.slice(separator + 1);
  if (
    key === scan.settings.repositoryKey ||
    key === scan.settings.sourceRepository?.repositoryId
  ) {
    return name;
  }
  return null;
}

function candidateLinesForDisambiguation(
  lines: readonly string[],
  lineIndex: number,
  offset: number,
  originalRef: string,
  repairedRef: string,
  relation: TaskRelation['relation'],
): string[] | null {
  const original = lines[lineIndex] ?? '';
  const before = original.slice(0, offset);
  const after = original.slice(offset + originalRef.length);
  const typedInline = `{ ref: ${repairedRef}, relation: ${relation}, kind: task }`;

  // 1) Block mapping `ref:` line (e.g. `  - ref: docs/backlog/in-progress/x.md` or `    ref: ...`)
  const blockRef = /^([ \t]*)(?:-[ \t]+)?ref:[ \t]+$/.exec(before);
  if (blockRef !== null && /^[ \t]*(?:#.*)?\r?$/.test(after)) {
    const ending = original.endsWith('\r') ? '\r' : '';
    const indent = `${blockRef[1] ?? ''}${before.includes('-') ? '  ' : ''}`;
    const updatedLine = `${before}${repairedRef}${after}`;
    return [
      ...lines.slice(0, lineIndex),
      updatedLine,
      `${indent}kind: task${ending}`,
      ...lines.slice(lineIndex + 1),
    ];
  }

  // 2) Flow mapping `{ ref: ..., relation: ... }` on the same line
  if (/\bref:[ \t]*$/.test(before) && after.includes('}')) {
    const closeBrace = after.indexOf('}');
    const replaced = `${before}${repairedRef}${after.slice(0, closeBrace)}, kind: task${after.slice(closeBrace)}`;
    return lines.with(lineIndex, replaced);
  }

  // 3) Plain string slot (block sequence item, plain scalar, or flow sequence item)
  return lines.with(lineIndex, `${before}${typedInline}${after}`);
}

function provenRelatedCandidate(input: {
  beforeLines: readonly string[];
  afterLines: readonly string[];
  beforeEntries: readonly TaskRelation[];
  targetEntryIndex: number;
  expectedRef: string;
  expectedRelation: TaskRelation['relation'];
  expectedKind: TaskRelation['kind'];
}): boolean {
  const beforeHeader = frontmatterOf(input.beforeLines.join('\n'));
  const afterHeader = frontmatterOf(input.afterLines.join('\n'));
  const beforeMap = parseHeaderMapping(beforeHeader);
  const afterMap = parseHeaderMapping(afterHeader);
  if (beforeMap === null || afterMap === null) return false;
  const withoutRelated = (mapping: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(mapping).filter(([key]) => key !== 'related'));
  if (!isDeepStrictEqual(withoutRelated(beforeMap), withoutRelated(afterMap))) {
    return false;
  }
  const afterRelations = readTaskRelations(afterHeader);
  if (afterRelations.issues.length > 0) return false;
  if (afterRelations.entries.length !== input.beforeEntries.length) return false;
  return afterRelations.entries.every((candidate, idx) => {
    const prior = input.beforeEntries[idx];
    if (!prior) return false;
    if (idx === input.targetEntryIndex) {
      return (
        candidate.ref === input.expectedRef &&
        candidate.relation === input.expectedRelation &&
        candidate.kind === input.expectedKind
      );
    }
    return (
      candidate.ref === prior.ref &&
      candidate.relation === prior.relation &&
      candidate.kind === prior.kind
    );
  });
}

/** The `related` field, read through the relation parser, because its entries are YAML. */
export function inspectRelatedField(scan: FileScan): TaskRelation[] {
  const { file, lines, reference } = scan;
  const related = readTaskRelations(scan.frontmatter);
  for (const issue of related.issues) {
    reference.push({
      file,
      line: issue.line + 1,
      token: issue.token,
      reason: issue.reason,
      hint: issue.message,
      repairable: false,
    });
  }
  /*
   * Process entries from bottom-right to top-left so rewriting a token on a multi-entry line
   * or inserting a `kind: task` line in a block mapping never shifts the line/column of an
   * earlier entry on the same pass. Findings are pushed back in document order afterwards.
   */
  const ordered = related.entries.map((entry, idx) => ({ entry, idx }));
  const byReversePosition = [...ordered].sort(
    (left, right) =>
      right.entry.line - left.entry.line || right.entry.column - left.entry.column,
  );
  const findingsByIndex = new Map<number, BacklogFinding[]>();
  const workingEntries = [...related.entries];

  for (const { entry, idx } of byReversePosition) {
    const lineIndex = entry.line;
    const work = inspectReferenceSlot(
      { field: 'related', index: lineIndex, prefix: '', value: entry.ref, suffix: '' },
      file,
      scan.tasks,
      scan.documents,
      scan.settings.registeredKeys,
    );
    if (work.line !== entry.ref) {
      const isStageRepair = work.findings.some(
        (finding) => finding.reason === 'stage-in-reference' && finding.repairable,
      );
      const localName = isStageRepair ? localCollidingTaskName(work.line, scan) : null;
      const collidesWithDocument =
        isStageRepair &&
        entry.kind === undefined &&
        localName !== null &&
        scan.tasks.has(localName) &&
        scan.nonTaskDocuments.has(localName);
      const original = lines[lineIndex] ?? '';
      const offset = original.indexOf(entry.ref, entry.column - 1);
      const typedHint = `{ ref: ${work.line}, relation: ${entry.relation}, kind: task }`;

      if (offset >= 0 && !collidesWithDocument) {
        lines[lineIndex] =
          original.slice(0, offset) +
          work.line +
          original.slice(offset + entry.ref.length);
        workingEntries[idx] = { ...entry, ref: work.line };
        scan.changed = true;
        findingsByIndex.set(idx, work.findings);
        continue;
      }

      if (offset >= 0 && collidesWithDocument) {
        const candidateLines = candidateLinesForDisambiguation(
          lines,
          lineIndex,
          offset,
          entry.ref,
          work.line,
          entry.relation,
        );
        if (
          candidateLines !== null &&
          provenRelatedCandidate({
            beforeLines: lines,
            afterLines: candidateLines,
            beforeEntries: workingEntries,
            targetEntryIndex: idx,
            expectedRef: work.line,
            expectedRelation: entry.relation,
            expectedKind: 'task',
          })
        ) {
          lines.splice(0, lines.length, ...candidateLines);
          workingEntries[idx] = { ...entry, ref: work.line, kind: 'task' };
          scan.changed = true;
          findingsByIndex.set(
            idx,
            work.findings.map((finding) =>
              finding.reason === 'stage-in-reference'
                ? {
                    ...finding,
                    hint: `A reference names a file, never a stage — and ${localName} also matches a non-backlog document: write ${typedHint}`,
                  }
                : finding,
            ),
          );
          continue;
        }
      }

      findingsByIndex.set(
        idx,
        work.findings.map((finding) => ({
          ...finding,
          repairable: false,
          hint: collidesWithDocument
            ? `A reference names a file, never a stage — and ${localName} also matches a non-backlog document; dropping the stage alone would become ambiguous, write ${typedHint}`
            : `${finding.hint}; YAML spelling cannot be replaced safely, edit this reference explicitly`,
        })),
      );
      continue;
    }
    findingsByIndex.set(idx, work.findings);
  }
  for (let idx = 0; idx < related.entries.length; idx += 1) {
    reference.push(...(findingsByIndex.get(idx) ?? []));
  }
  return related.entries;
}

/** The other declared reference fields, one slot to a line. */
export function inspectReferenceFields(scan: FileScan): void {
  const { file, lines, settings } = scan;
  for (const slot of referenceSlots(
    lines,
    settings.referenceFields.filter((field) => field !== 'related'),
  )) {
    const work = inspectReferenceSlot(
      slot,
      file,
      scan.tasks,
      scan.documents,
      settings.registeredKeys,
    );
    scan.reference.push(...work.findings);
    if (work.line !== lines[slot.index]) {
      lines[slot.index] = work.line;
      scan.changed = true;
    }
  }
}

/** Links in every prose line of the document outside Markdown code fences. */
export function inspectLineLinks(scan: FileScan): void {
  const { file, lines } = scan;
  const headerEnd = FENCE.test(lines[0] ?? '')
    ? lines.findIndex((line, index) => index > 0 && FENCE.test(line))
    : -1;
  const bodyStart = headerEnd === -1 ? 0 : headerEnd + 1;
  const mask = proseMask(lines.slice(bodyStart));
  lines.forEach((line, index) => {
    if (index >= bodyStart && !mask[index - bodyStart]) return;
    const links = inspectLinks(line, file, index + 1, scan.tasks);
    scan.reference.push(...links.findings);
    if (links.line !== line) {
      lines[index] = links.line;
      scan.changed = true;
    }
  });
}
