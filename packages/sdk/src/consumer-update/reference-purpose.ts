import path from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import type { ConsumerGateDeclaration } from '../accountability/schemas.ts';
import { frontmatterHeader } from '../frontmatter.ts';
import type { HistoricalReference } from './schemas.ts';

type RecordPurpose = Pick<HistoricalReference, 'purpose' | 'reason'>;

/** Parse only document metadata; unknown or malformed records remain actionable. */
function frontmatter(contents: string): unknown {
  const header = frontmatterHeader(contents);
  if (!header) return null;
  try {
    const document = parseDocument(header, { uniqueKeys: true });
    if (document.errors.length > 0 || document.warnings.length > 0) return null;
    return document.toJS({ maxAliasCount: 0 });
  } catch {
    // tolerates: invalid or aliased record metadata stays actionable, so no pin is suppressed.
    return null;
  }
}

/** Canonical documentation roles declare record purpose; a folder alone never classifies code. */
export function historicalReferencePurpose(input: {
  file: string;
  contents: string;
  declarations: ConsumerGateDeclaration['referencePurposes'];
}): RecordPurpose | null {
  const extension = path.extname(input.file).toLowerCase();
  /*
   * Executable modules, including MDX, never become history through a record glob, unless the
   * declaration says its paths hold source kept as it ran.
   */
  const record = ['.json', '.jsonl', '.log', '.txt', '.md'].includes(extension);
  for (const declaration of input.declarations) {
    if (!record && !declaration.recordedSource) continue;
    if (declaration.paths.some((pattern) => new Bun.Glob(pattern).match(input.file)))
      return { purpose: 'declared-history', reason: declaration.reason };
  }
  if (!record) return null;
  const markdown = extension === '.md';
  if (markdown && /(?:^|\/)docs\/backlog\/done\//.test(input.file)) {
    if (
      z.object({ status: z.literal('done') }).safeParse(frontmatter(input.contents))
        .success
    )
      return {
        purpose: 'completed-task',
        reason: 'Completed task records preserve the accepted release identity',
      };
  }
  if (markdown && /(?:^|\/)docs\/research\//.test(input.file)) {
    if (
      z.object({ type: z.literal('research') }).safeParse(frontmatter(input.contents))
        .success
    )
      return {
        purpose: 'research',
        reason:
          'Research records preserve the identity observed during their measurements',
      };
  }
  if (/(?:^|\/)docs\/evidence\/[^/]+\//.test(input.file)) {
    return {
      purpose: 'evidence',
      reason: 'Task evidence records preserve their original observed bytes',
    };
  }
  return null;
}
