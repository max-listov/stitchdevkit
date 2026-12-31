import {
  formatDocumentStatusFinding,
  inspectDocumentStatuses,
} from './document-status.ts';
import {
  DOCUMENT_STATUSES,
  type DocumentStatusReport,
  DocumentStatusReportSchema,
  DocumentTypeSchema,
} from './document-status-schema.ts';

/** `research: 2 waiting, 10 completed`, a line for every type the repository has. */
function countLines(report: DocumentStatusReport): string[] {
  return DocumentTypeSchema.options.flatMap((type) => {
    const said = report.documents.filter((document) => document.type === type);
    const counts = DOCUMENT_STATUSES[type].flatMap((status) => {
      const count = said.filter((document) => document.status === status).length;
      return count === 0 ? [] : [`${count} ${status}`];
    });
    return counts.length === 0 ? [] : [`${type}: ${counts.join(', ')}`];
  });
}

/** What `devkit doc status` prints: the counts, then every document that does not say how it stands. */
export async function documentStatusLines(
  input: Parameters<typeof inspectDocumentStatuses>[0],
  json: boolean,
): Promise<string[]> {
  const report = await inspectDocumentStatuses(input);
  if (json) return [JSON.stringify(DocumentStatusReportSchema.parse(report), null, 2)];
  const lines = countLines(report);
  const waiting = report.documents.filter(({ status }) => status === 'waiting');
  if (waiting.length > 0) {
    lines.push('', 'Waits for a decision:');
    lines.push(
      ...waiting.map(({ file, title }) => `  ${file}${title ? ` — ${title}` : ''}`),
    );
  }
  for (const [heading, findings] of [
    [`Changed since ${report.since} and refused by the check:`, report.findings],
    ['From before, refused once they are changed:', report.earlier],
  ] as const)
    if (findings.length > 0)
      lines.push(
        '',
        heading,
        ...findings.map((finding) => `  ${formatDocumentStatusFinding(finding)}`),
      );
  if (report.material > 0)
    lines.push(
      '',
      `${report.material} file(s) without a header in folders of their own are material`,
    );
  return lines.length === 0 ? ['no research, decisions or architecture here'] : lines;
}
