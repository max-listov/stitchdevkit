import {
  type CliCommand,
  type CliContext,
  describeFailure,
  refuse,
  resolvePath,
} from './cli-context.ts';
import { type EnglishTextReport, inspectEnglishText } from './english-text.ts';

import { readPassport } from './passport.ts';
import type { Passport } from './passport-schema.ts';

const USAGE =
  'Usage: devkit-quality english-text [--root <dir>] [--staged] [--json] [paths...]\n' +
  'Refuses a letter of any script but Latin in the text files Git lists and in their names. --staged reads the index, for a commit hook.';

const ALLOWED_OPTIONS = new Set(['--help', '--json', '--root', '--staged']);
const SHOWN_FINDINGS = 50;

/** The places a passport lets hold another language. */
export function englishTextPlaces(passport: Passport | null): readonly string[] {
  return (passport?.rules?.englishText?.allow ?? []).map((entry) => entry.path);
}

/** Print a report the way the step of `check` and the command both do; the exit code. */
export function sayEnglishText(context: CliContext, report: EnglishTextReport): number {
  if (report.status === 'clean') {
    context.out(`✅ english text: ${report.checkedFiles} file(s) clean`);
    return 0;
  }
  for (const { file, line, letter } of report.findings.slice(0, SHOWN_FINDINGS))
    context.err(
      line === null ? `${file}: its name holds ${letter}` : `${file}:${line}: ${letter}`,
    );
  for (const entry of report.idle)
    context.err(
      `rules.englishText.allow names ${entry}, which holds no text in another language; remove it`,
    );
  if (report.findings.length === 0) return 1;
  const hidden = report.findings.length - SHOWN_FINDINGS;
  if (hidden > 0) context.err(`… and ${hidden} more line(s)`);
  context.err(
    `❌ english text: ${report.findings.length} line(s) hold a letter of another script. This repository is public and written in English: translate the text; a dictionary or a catalog of translations is named with its reason in rules.englishText.allow of .passport.json`,
  );
  return 1;
}

export const runEnglishText: CliCommand = async (context) => {
  if (context.options.has('--help')) {
    context.out(USAGE);
    return 0;
  }
  const unsupported = [...context.options.keys()].filter(
    (option) => !ALLOWED_OPTIONS.has(option),
  );
  const unknown = context.paths.find((entry) => entry.startsWith('-'));
  const staged = context.options.has('--staged');
  if (unsupported.length > 0 || unknown !== undefined)
    return refuse(
      context,
      `english-text does not accept ${[...unsupported, ...(unknown === undefined ? [] : [unknown])].join(', ')}\n${USAGE}`,
      2,
    );
  if (staged && context.paths.length > 0)
    return refuse(context, `--staged takes no paths\n${USAGE}`, 2);
  const root = context.options.get('--root');
  try {
    const directory = root === undefined ? context.cwd : resolvePath(context, root);
    const report = await inspectEnglishText({
      root: directory,
      allow: englishTextPlaces(await readPassport(directory)),
      staged,
      ...(context.paths.length === 0 ? {} : { paths: context.paths }),
    });
    if (!context.options.has('--json')) return sayEnglishText(context, report);
    context.out(JSON.stringify(report, null, 2));
    return report.status === 'clean' ? 0 : 1;
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
};
