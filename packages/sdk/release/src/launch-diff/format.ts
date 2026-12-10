import type { LaunchDiffReport, LaunchDiffValue, LaunchFieldDiff } from './contract.ts';

function formatValue(value: LaunchDiffValue): string {
  if (value === null) return '<unset>';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function formatFieldLine(diff: LaunchFieldDiff): string {
  const mapping = diff.semanticMapping
    ? ` (legacy ${diff.semanticMapping.legacyField} <-> ${diff.semanticMapping.systemdField})`
    : '';
  return `  ${diff.field}: now=${formatValue(diff.live)} -> after=${formatValue(diff.desired)}${mapping}`;
}

/**
 * Render a human-readable pre-release launch diff showing per-process field changes
 * (`now -> after`) and explicit `unchanged` / `changed` / `unknown` verdicts.
 */
export function formatLaunchDiffReport(report: LaunchDiffReport): string {
  const envPart = report.environment ? `/${report.environment}` : '';
  const header = `launch-diff: ${report.outcome} (${report.projectId}${envPart} against ${report.target})`;

  if (report.outcome === 'unchanged') {
    if (report.processes.length === 0) return `${header} — 0 processes`;
    const names = report.processes.map((entry) => entry.processName).join(', ');
    return `${header} — ${report.processes.length} process(es) match (${names})`;
  }

  const lines: string[] = [header];
  if (report.reason) {
    lines.push(`  reason: ${report.reason}`);
  }

  for (const entry of report.processes) {
    const label = entry.unit ? `${entry.processName} (${entry.unit})` : entry.processName;
    if (entry.outcome === 'unchanged') {
      lines.push(`process ${label} [unchanged]`);
      continue;
    }
    if (entry.outcome === 'unknown') {
      lines.push(
        `process ${label} [unknown]: ${entry.reason ?? 'live definition unreadable'}`,
      );
      continue;
    }
    lines.push(`process ${label} [${entry.outcome}]:`);
    for (const diff of entry.diffs) {
      lines.push(formatFieldLine(diff));
    }
  }

  return lines.join('\n');
}
