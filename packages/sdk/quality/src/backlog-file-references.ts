import {
  inspectLinks,
  inspectReferenceSlot,
  referenceSlots,
} from './backlog-contract-references.ts';
import type { FileScan } from './backlog-file-scan.ts';
import { readTaskRelations, type TaskRelation } from './task-relations.ts';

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
  for (const entry of related.entries) {
    const index = entry.line;
    const work = inspectReferenceSlot(
      { field: 'related', index, prefix: '', value: entry.ref, suffix: '' },
      file,
      scan.tasks,
      scan.documents,
      scan.settings.registeredKeys,
    );
    if (work.line !== entry.ref) {
      const original = lines[index] ?? '';
      const offset = original.indexOf(entry.ref, entry.column - 1);
      if (offset >= 0) {
        lines[index] =
          original.slice(0, offset) +
          work.line +
          original.slice(offset + entry.ref.length);
        scan.changed = true;
      } else {
        reference.push(
          ...work.findings.map((finding) => ({
            ...finding,
            repairable: false,
            hint: `${finding.hint}; YAML spelling cannot be replaced safely, edit this reference explicitly`,
          })),
        );
        continue;
      }
    }
    reference.push(...work.findings);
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

/** Links in every line of the document. */
export function inspectLineLinks(scan: FileScan): void {
  const { file, lines } = scan;
  lines.forEach((line, index) => {
    const links = inspectLinks(line, file, index + 1, scan.tasks);
    scan.reference.push(...links.findings);
    if (links.line !== line) {
      lines[index] = links.line;
      scan.changed = true;
    }
  });
}
