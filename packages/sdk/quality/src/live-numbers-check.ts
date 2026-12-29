import { z } from 'zod';
import { readMarkdownTargets } from './document-media-files.ts';
import type { StampEnvironment } from './document-stamp-zone.ts';
import { askLiveNumbers, LIVE_SCHEME, liveNumbers } from './live-numbers.ts';

/** What `stitchmux live check --json` says; what else it says is its own. */
const CheckedNamesSchema = z.object({
  unknown: z.array(z.object({ name: z.string() })),
  /** How the names it knows are written. */
  forms: z.array(z.string()),
});

/** A live number whose name nobody knows. */
export interface LiveNumberFinding {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly message: string;
}

export interface LiveNumbersReport {
  readonly checkedFiles: number;
  /** How many live numbers the documents have. */
  readonly numbers: number;
  readonly findings: readonly LiveNumberFinding[];
  /** Why the names were not checked; `null` when they were, or when there are none. */
  readonly notChecked: string | null;
}

/** Whether the live numbers of documents have names that are known. Documents without any start no program. */
export async function inspectLiveNumbers(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
  readonly environment: StampEnvironment;
}): Promise<LiveNumbersReport> {
  const documents = await readMarkdownTargets(input);
  const found = documents.flatMap(({ absolute, file, content }) =>
    liveNumbers(content).map((number) => ({ ...number, file, absolute })),
  );
  const report = { checkedFiles: documents.length, numbers: found.length };
  if (found.length === 0) return { ...report, findings: [], notChecked: null };
  const answer = await askLiveNumbers(
    'check',
    [...new Set(found.map(({ absolute }) => absolute))],
    CheckedNamesSchema,
    input.environment,
  );
  if ('silent' in answer) return { ...report, findings: [], notChecked: answer.silent };
  /* A name is known or not wherever it stands, so the lines are DevKit's own reading. */
  const unknown = new Set(answer.said.unknown.map(({ name }) => name));
  return {
    ...report,
    findings: found
      .filter(({ name }) => unknown.has(name))
      .map(({ file, line, name }) => ({
        file,
        line,
        name,
        message: `no live number has this name; known are ${answer.said.forms.join(', ')}`,
      })),
    notChecked: null,
  };
}

export const formatLiveNumberFinding = (finding: LiveNumberFinding): string =>
  `${finding.file}:${finding.line} ${LIVE_SCHEME}${finding.name} — ${finding.message}`;

/** What is said of a report that has no findings; `null` when the documents have no live number. */
export function describeLiveNumbers(report: LiveNumbersReport): string | null {
  if (report.numbers === 0) return null;
  return report.notChecked === null
    ? `live numbers: ${report.numbers} with a known name`
    : `live numbers: the names of ${report.numbers} were NOT checked — ${report.notChecked}`;
}
