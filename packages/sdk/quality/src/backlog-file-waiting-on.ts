import { type FileScan, reportOnRecord } from './backlog-file-scan.ts';
import { readTaskWaitingOn } from './task-waiting-on.ts';

export function inspectTaskWaitingOn(scan: FileScan): void {
  if (!scan.isTask) return;
  const result = readTaskWaitingOn(scan.frontmatter);
  // Syntax is already reported by the header lane when the entire YAML is unreadable.
  const issues = [...result.errors, ...result.rejected.flatMap((entry) => entry.issues)];
  for (const issue of issues) {
    if (
      issue.reason === 'waiting-on-invalid-yaml' &&
      scan.findings.some(
        (finding) =>
          finding.reason === 'frontmatter-unparseable' ||
          finding.reason === 'duplicate-frontmatter-key',
      )
    )
      continue;
    reportOnRecord(scan, {
      file: scan.file,
      line: issue.line + 1,
      token: issue.path.join('.'),
      reason: issue.reason,
      hint: issue.message,
      repairable: false,
    });
  }
}
