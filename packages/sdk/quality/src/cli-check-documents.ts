import type { CliCommand } from './cli-context.ts';
import { describeFailure } from './cli-context.ts';
import {
  formatDocumentHeaderFinding,
  inspectDocumentHeaders,
} from './document-header.ts';
import { formatDocumentIdFinding, inspectDocumentIds } from './document-id.ts';
import { numbersForbiddenBy } from './document-id-known.ts';
import {
  formatDocumentReviewFinding,
  inspectDocumentReviews,
} from './document-reviews.ts';
import {
  describeLiveNumbers,
  formatLiveNumberFinding,
  inspectLiveNumbers,
} from './live-numbers-check.ts';
import { formatWorkFileFinding, inspectWorkFiles } from './work-file-check.ts';

/** What one reading of the documents says: the lines of what is wrong, and one for when nothing is. */
interface Judged {
  readonly told: readonly string[];
  readonly isWrong: boolean;
  readonly fine: string;
}

/** A judgement of the documents as a step: a failure to read them fails it with its reason. */
const step =
  (judge: (context: Parameters<CliCommand>[0]) => Promise<Judged>): CliCommand =>
  async (context) => {
    try {
      const { told, isWrong, fine } = await judge(context);
      for (const line of told) context.err(line);
      if (isWrong) return 1;
      context.out(fine);
      return 0;
    } catch (error) {
      context.err(describeFailure(error));
      return 1;
    }
  };

/** The steps of `check` that read the headers and the text of every document. */
export const DOCUMENT_STEPS: readonly { name: string; run: CliCommand }[] = [
  {
    name: 'document ids',
    run: step(async ({ cwd }) => {
      const findings = await inspectDocumentIds([{ root: cwd }]);
      return {
        told: findings.map(formatDocumentIdFinding),
        isWrong: findings.length > 0,
        fine:
          (await numbersForbiddenBy(cwd)) === null
            ? '✅ document ids: every number is one of DevKit and stands in one file'
            : '✅ document ids: no document carries a number, as in every repository others read',
      };
    }),
  },
  {
    name: 'works',
    run: step(async ({ cwd }) => {
      const { works, findings } = await inspectWorkFiles({ root: cwd });
      return {
        told: findings.map(formatWorkFileFinding),
        isWrong: findings.some(({ level }) => level === 'error'),
        fine: `✅ works: ${works} read`,
      };
    }),
  },
  {
    name: 'document headers',
    run: step(async ({ cwd }) => {
      const findings = await inspectDocumentHeaders({ root: cwd });
      return {
        told: findings.map(formatDocumentHeaderFinding),
        isWrong: findings.length > 0,
        fine: '✅ document headers: every header can be read and stands in the one order',
      };
    }),
  },
  {
    name: 'document reviews',
    run: step(async ({ cwd }) => {
      const findings = await inspectDocumentReviews({ root: cwd });
      return {
        told: findings.map(formatDocumentReviewFinding),
        isWrong: findings.length > 0,
        fine: '✅ document reviews: every row can be read',
      };
    }),
  },
  {
    name: 'live numbers',
    run: step(async ({ cwd, environment }) => {
      const report = await inspectLiveNumbers({
        root: cwd,
        environment: environment ?? null,
      });
      const said = describeLiveNumbers(report) ?? 'live numbers: the documents have none';
      return {
        told: report.findings.map(formatLiveNumberFinding),
        isWrong: report.findings.length > 0,
        fine: `${report.notChecked === null ? '✅' : '⚠️'} ${said}`,
      };
    }),
  },
];
