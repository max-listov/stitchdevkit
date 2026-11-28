import type { EpochContext } from './context.ts';
import type { SignatureRow } from './window-contract.ts';

const SHORT_SHA = 7;
const MS_PER_DAY = 86_400_000;
const BYTES_PER_MIB = 1024 * 1024;

/** A table cell: signatures are free text, and a pipe or a newline would break the row. */
function cell(value: string | number | null): string {
  return value === null
    ? '—'
    : String(value).replaceAll('|', '\\|').replaceAll(/\s+/g, ' ');
}

function row(...cells: (string | number | null)[]): string {
  return `| ${cells.map(cell).join(' | ')} |`;
}

function table(header: readonly string[], rows: readonly string[]): string[] {
  return [row(...header), row(...header.map(() => '---')), ...rows, ''];
}

function days(milliseconds: number): string {
  return `${(milliseconds / MS_PER_DAY).toFixed(1)} d`;
}

function sourceSection(source: EpochContext['sources'][number]): string[] {
  const lines = [`## Log: ${source.id} (${source.kind}) — ${source.status}`, ''];
  for (const reason of source.reasons)
    lines.push(`- ${reason.code}${reason.detail ? `: ${reason.detail}` : ''}`);
  const { stats } = source;
  lines.push(
    `- in window ${stats.recordsInWindow} of ${stats.recordsInEpoch} records in the epoch; ` +
      `${stats.filesRead} files read, ${stats.filesSkippedBeforeEpoch} older than the epoch skipped; ` +
      `${stats.untimestamped} without a time, ${stats.unparsed} unparsed, ${stats.oversizedLines} oversized lines`,
    `- days clean: ${source.daysClean ?? `unknown (${source.status})`}; ` +
      `signature overflow: ${source.overflow.records} records beyond ${source.overflow.limit} keys`,
    '',
  );
  if (source.signatures.length > 0) {
    lines.push(
      `### Signatures (${source.signatures.length} shown, ${source.omittedSignatures} omitted)`,
      '',
      ...table(
        [
          'new',
          'severity',
          'window',
          'epoch',
          'first seen',
          'last seen',
          'stream',
          'signature',
        ],
        source.signatures.map((signature: SignatureRow) =>
          row(
            signature.isNew ? 'NEW' : '',
            signature.severity,
            signature.countInWindow,
            signature.countInEpoch,
            signature.firstAt,
            signature.lastAt,
            signature.streams.join('+'),
            signature.signature,
          ),
        ),
      ),
    );
  }
  if (source.serverErrors.length > 0) {
    lines.push(
      `### 5xx (${source.serverErrors.length} shown, ${source.omittedServerErrors} omitted)`,
      '',
      ...table(
        ['status', 'route', 'window', 'first seen', 'last seen'],
        source.serverErrors.map((error) =>
          row(
            error.status,
            error.route,
            error.countInWindow,
            error.firstAt,
            error.lastAt,
          ),
        ),
      ),
    );
  }
  return lines;
}

function releaseSection(context: EpochContext): string[] {
  const lines = [
    '## Releases',
    '',
    `Serving \`${context.serving.releaseSha.slice(0, SHORT_SHA)}\` since ${context.serving.activatedAt}.`,
    '',
  ];
  const { releases } = context;
  if (releases.status === 'unavailable')
    return [
      ...lines,
      `Release runs of the window: unavailable (${releases.reason}).`,
      '',
    ];
  if (releases.gap)
    lines.push(
      `The node's journal begins ${releases.coverageStartsAt ?? 'with no record'}: ` +
        'releases before that are only in the epoch journal.',
      '',
    );
  lines.push(
    ...(releases.runs.length === 0
      ? ['No release run in the window.', '']
      : table(
          ['sha', 'state', 'started', 'last event', 'verified'],
          releases.runs.map((run) =>
            row(
              run.sha.slice(0, SHORT_SHA),
              run.state,
              run.startedAt,
              run.lastEventAt,
              run.verified ? 'yes' : 'no',
            ),
          ),
        )),
  );
  return lines;
}

function resourceSection(context: EpochContext): string[] {
  const { rows, unavailable } = context.resources;
  return [
    '## Resources (snapshot at generation time)',
    '',
    ...(rows.length === 0
      ? ['No process row.', '']
      : table(
          ['process', 'state', 'restarts', 'uptime', 'memory MiB', 'cpu %', 'release'],
          rows.map((process) =>
            row(
              process.processName,
              process.state,
              process.restarts,
              process.uptimeMs === null ? null : days(process.uptimeMs),
              process.memoryBytes === null
                ? null
                : (process.memoryBytes / BYTES_PER_MIB).toFixed(1),
              process.cpuPercent,
              process.releaseSha?.slice(0, SHORT_SHA) ?? null,
            ),
          ),
        )),
    ...unavailable.flatMap((entry, index) => [
      `- ${entry.target}: unavailable (${entry.reason})`,
      ...(index === unavailable.length - 1 ? [''] : []),
    ]),
  ];
}

function probeSection(context: EpochContext): string[] {
  const { probe } = context;
  if (probe.status === 'absent')
    return ['## Project probe', '', 'The project declares none.', ''];
  if (probe.status === 'failed')
    return ['## Project probe', '', `Unavailable: ${probe.reason}.`, ''];
  return [
    '## Project probe',
    '',
    ...table(
      ['metric', 'value', 'unit'],
      probe.metrics.map((metric) => row(metric.name, metric.value, metric.unit)),
    ),
  ];
}

function gapSection(context: EpochContext): string[] {
  if (context.gaps.length === 0) return [];
  return ['## Not read', '', ...context.gaps.map((line) => `- ${line}`), ''];
}

/** The context for the agent: the same facts as the JSON, read top to bottom. */
export function renderEpochContext(context: EpochContext): string {
  const { epoch } = context;
  const lines = [
    `# Epoch context: ${epoch.id}`,
    '',
    `- window ${context.window.from} → ${context.window.to}`,
    `- epoch started ${epoch.startedAt} (${epoch.scope}), cadence ${epoch.cadence}, ` +
      `${epoch.slices} slices, last ${epoch.lastSliceAt ?? 'none'}`,
    `- days without a new warn-or-worse signature: ${context.daysClean ?? `unknown (${context.daysCleanUnknown})`}`,
    '',
    ...releaseSection(context),
    ...context.sources.flatMap(sourceSection),
    ...resourceSection(context),
    ...probeSection(context),
    ...gapSection(context),
  ];
  return `${lines.join('\n').trimEnd()}\n`;
}
