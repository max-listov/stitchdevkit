import path from 'node:path';
import { assertProductReleaseTreeReady } from '../../release/src/product/product-release-preflight.ts';
import { CHANGELOG_MAX_BYTES } from '../../release/src/release/changelog.ts';
import type { ReleaseUnit } from '../../release/src/release/unit-contract.ts';
import { readBoundedRegularFileOrNull } from '../../src/bounded-file.ts';
import { CodedError } from '../../src/coded-error.ts';
import { readDeclaredProductUnit } from '../../src/release-declaration-read.ts';
import type { ChangelogFinding } from './changelog-check.ts';

/** The refusals of the deploy about a release summary, which this check owes the operator. */
const SUMMARY_REFUSALS: ReadonlySet<string> = new Set([
  'release-content-summary-missing',
  'release-content-summary-invalid',
]);

/**
 * Whether the notes the product release would carry open with the summary its unit asks for, judged
 * by the tree check `devkit check` runs before a deploy (`assertProductReleaseTreeReady`), so the
 * line is the deploy's own. Its other refusals — notes not written yet for a delivery that changed,
 * a version its strategy does not read — are about whether the tree is ready to release now, which
 * `devkit check` answers; a changelog that is well formed but not yet due for a release is not a
 * changelog defect.
 */
export async function releaseSummaryFindings(
  root: string,
  readUnit: (
    root: string,
  ) => ReturnType<typeof readDeclaredProductUnit> = readDeclaredProductUnit,
): Promise<ChangelogFinding[]> {
  const declared = await readUnit(root);
  if (declared.status === 'none') return [];
  if (declared.status === 'unreadable')
    return [
      {
        file: declared.module,
        line: 1,
        message: `the release declaration cannot be read for its release summary policy: ${declared.reason}`,
      },
    ];
  try {
    await assertProductReleaseTreeReady({ root, unit: declared.unit });
    return [];
  } catch (error) {
    /* A refusal is an `Error` naming its code; a defect is one of JavaScript's own and stays one. */
    if (
      !(error instanceof Error) ||
      error instanceof TypeError ||
      error instanceof RangeError ||
      error instanceof ReferenceError ||
      error instanceof SyntaxError
    )
      throw error;
    if (!(error instanceof CodedError) || !SUMMARY_REFUSALS.has(error.code)) return [];
    return [
      {
        file: declared.unit.changelog,
        line: await sectionLine(root, declared.unit, error.message),
        message: error.message,
      },
    ];
  }
}

/** The line of the section a summary refusal names (`… <unit> <section>: …`), or the first. */
async function sectionLine(
  root: string,
  unit: ReleaseUnit,
  message: string,
): Promise<number> {
  const section = message.split(':')[1]?.trim().split(' ')[1];
  const markdown = await readBoundedRegularFileOrNull(
    path.join(root, unit.changelog),
    CHANGELOG_MAX_BYTES,
  );
  if (section === undefined || markdown === null) return 1;
  const index = markdown
    .split('\n')
    .findIndex((line) =>
      new RegExp(`^##\\s+\\[?${RegExp.escape(section)}\\b`, 'u').test(line),
    );
  return index === -1 ? 1 : index + 1;
}
