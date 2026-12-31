import path from 'node:path';
import { frontmatterHeader } from '../../src/frontmatter.ts';
import { readDirentsOrEmpty } from '../../src/fs-presence.ts';
import { type ResearchStatus, ResearchStatusSchema } from './document-status-schema.ts';
import {
  RESEARCH_REQUIRED_BY_KIND,
  RESEARCH_REQUIRED_WHEN_COMPLETED,
  type ResearchContractReport,
  type ResearchFinding,
  type ResearchInspection,
  type ResearchKind,
  ResearchKindSchema,
} from './research-contract-schema.ts';

/**
 * The header as top-level fields with the line each sits on.
 *
 * Line numbers rather than field names alone, because a finding a reader cannot
 * jump to is a finding they will read once and not act on. Indented lines are
 * skipped: a list under `feeds` is the field doing its job.
 */
function headerFields(source: string): Map<string, { value: string; line: number }> {
  const fields = new Map<string, { value: string; line: number }>();
  const header = frontmatterHeader(source);
  if (header === null) return fields;
  const lines = header.split('\n');
  for (const [index, line] of lines.entries()) {
    const match = /^([A-Za-z][\w-]*):(.*)$/.exec(line);
    if (!match?.[1]) continue;
    fields.set(match[1], {
      value: (match[2] ?? '').trim().replace(/^["']|["']$/g, ''),
      line: index + 2,
    });
  }
  return fields;
}

function has(
  fields: Map<string, { value: string; line: number }>,
  field: string,
): boolean {
  const entry = fields.get(field);
  if (entry === undefined) return false;
  /*
   * A field can be present and say nothing. `verdict:` with an empty value passes a
   * presence check and leaves the reader exactly where they were, which is the
   * failure this whole vocabulary exists to remove — so presence means a value, and
   * a list written on following lines counts as one.
   */
  return entry.value.length > 0 || field === 'feeds' || field === 'batch';
}

/**
 * Read one research document against the declared form.
 *
 * Nothing here guesses a kind from the text. A document that does not declare one is
 * unmarked, which is a state and not a verdict: the corpus predates the form, and a
 * rule that reddened on adoption day would be reverted by the first person who ran
 * it.
 */
export function inspectResearchDocument(input: {
  file: string;
  source: string;
  /** Documents created before this are counted rather than judged. */
  since?: string | null;
  today?: Date;
}): ResearchInspection {
  const fields = headerFields(input.source);
  const findings: ResearchFinding[] = [];
  const declaredKind = fields.get('kind');
  const kindParsed = ResearchKindSchema.safeParse(declaredKind?.value);
  const kind: ResearchKind | null = kindParsed.success ? kindParsed.data : null;
  const declaredStatus = fields.get('status');
  const statusParsed = ResearchStatusSchema.safeParse(declaredStatus?.value);
  const status: ResearchStatus | null = statusParsed.success ? statusParsed.data : null;
  const created = fields.get('created')?.value ?? '';
  const beforeThreshold =
    input.since !== undefined &&
    input.since !== null &&
    created !== '' &&
    created.slice(0, 10) < input.since.slice(0, 10);
  const marked = kind !== null && status !== null;
  const line = (field: string, fallback = 1): number =>
    fields.get(field)?.line ?? fallback;
  const expired =
    kind === 'snapshot' &&
    (() => {
      const until = fields.get('valid-until')?.value ?? '';
      if (until === '') return false;
      const day = (input.today ?? new Date()).toISOString().slice(0, 10);
      return until.slice(0, 10) < day;
    })();
  if (beforeThreshold)
    return { file: input.file, kind, status, marked, expired, findings: [] };

  if (declaredKind === undefined || !kindParsed.success) {
    findings.push({
      file: input.file,
      line: line('kind'),
      field: 'kind',
      reason:
        declaredKind === undefined
          ? 'the document declares no kind'
          : `kind ${declaredKind.value} is not one the form declares`,
      hint: `declare one of ${ResearchKindSchema.options.join(', ')}`,
    });
  }
  if (declaredStatus === undefined || !statusParsed.success) {
    findings.push({
      file: input.file,
      line: line('status'),
      field: 'status',
      reason:
        declaredStatus === undefined
          ? 'the document declares no status'
          : declaredStatus.value === 'active'
            ? 'status active is not a research state: nearly every document in a corpus carries it, so it distinguishes nothing'
            : `status ${declaredStatus.value} is not a research state`,
      hint: `declare one of ${ResearchStatusSchema.options.join(', ')}`,
    });
  }
  for (const field of kind === null ? [] : RESEARCH_REQUIRED_BY_KIND[kind]) {
    if (has(fields, field)) continue;
    findings.push({
      file: input.file,
      line: line(field),
      field,
      reason: `a ${kind} owes ${field}`,
      hint:
        field === 'question'
          ? 'one sentence saying what the document answers'
          : field === 'source-url'
            ? 'the address the source was read from'
            : 'the date after which this reading is no longer about the present',
    });
  }
  if (status === 'completed')
    for (const field of RESEARCH_REQUIRED_WHEN_COMPLETED) {
      if (has(fields, field)) continue;
      findings.push({
        file: input.file,
        line: line(field),
        field,
        reason: 'a completed document owes a verdict',
        hint: 'one sentence saying what it came to; without it the conclusion is only in the body',
      });
    }
  return { file: input.file, kind, status, marked, expired, findings };
}

/**
 * Read every research document under the declared roots.
 *
 * The roots are a parameter rather than a constant: a repository says where its
 * documentation lives, and a directory name compiled in here would be a guess about
 * somebody else's layout — the mistake this package has already paid for once.
 */
export async function inspectResearchContract(input: {
  root: string;
  roots?: readonly string[];
  since?: string | null;
  today?: Date;
}): Promise<ResearchContractReport> {
  const roots = input.roots ?? ['docs/research'];
  const inspections: ResearchInspection[] = [];
  for (const directory of roots) {
    const absolute = path.join(input.root, directory);
    const entries = await readDirentsOrEmpty(absolute, { recursive: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const file = path.relative(
        input.root,
        path.join(entry.parentPath ?? absolute, entry.name),
      );
      inspections.push(
        inspectResearchDocument({
          file,
          source: await Bun.file(path.join(input.root, file)).text(),
          since: input.since ?? null,
          ...(input.today ? { today: input.today } : {}),
        }),
      );
    }
  }
  const ordered = [...inspections].sort((left, right) =>
    left.file < right.file ? -1 : left.file > right.file ? 1 : 0,
  );
  return {
    findings: ordered.flatMap((inspection) => inspection.findings),
    examined: ordered.length,
    unmarked: ordered.filter((inspection) => !inspection.marked).map((one) => one.file),
    expired: ordered.filter((inspection) => inspection.expired).map((one) => one.file),
    since: input.since ?? null,
  };
}

/**
 * One line a reader can act on, or one that says nothing was read.
 *
 * An empty corpus and a clean one are different answers, and a verdict line that
 * printed the same sentence for both is how a directory nobody had migrated read as
 * a directory in perfect order.
 */
export function describeResearchContract(report: ResearchContractReport): string {
  if (report.examined === 0)
    return 'research contract NOT examined: no research documents were found under the declared roots';
  const parts = [
    `${report.findings.length} finding(s) across ${report.examined} research document(s)`,
  ];
  if (report.unmarked.length > 0)
    parts.push(
      `${report.unmarked.length} predate the form and need marking${report.since === null ? '' : ` (rules apply from ${report.since})`}`,
    );
  if (report.expired.length > 0)
    parts.push(`${report.expired.length} snapshot(s) past valid-until read as outdated`);
  return parts.join('; ');
}
