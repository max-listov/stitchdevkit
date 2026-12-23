import {
  type CliCommand,
  type CliContext,
  describeFailure,
  refuse,
  resolvePath,
} from './cli-context.ts';
import { readPassport } from './passport.ts';
import { inspectProseScripts, type ProseScriptsReport } from './prose-scripts.ts';

const USAGE =
  'Usage: devkit-quality prose-scripts [--root <dir>] [--staged] [--json] [paths...]\n' +
  'Refuses documents and comments that are not in the scripts rules.proseScripts of .passport.json declares; without the declaration nothing is checked. --staged reads the index, for a commit hook.';

const ALLOWED_OPTIONS = new Set(['--help', '--json', '--root', '--staged']);
const SHOWN_FINDINGS = 50;

/** Print a report the way the step of `check` and the command both do; the exit code. */
export function sayProseScripts(context: CliContext, report: ProseScriptsReport): number {
  if (report.status === 'clean') {
    context.out(`✅ prose scripts: ${report.checkedFiles} file(s) clean`);
    return 0;
  }
  for (const { file, line } of report.findings.slice(0, SHOWN_FINDINGS))
    context.err(`${file}:${line}`);
  const hidden = report.findings.length - SHOWN_FINDINGS;
  if (hidden > 0) context.err(`… and ${hidden} more line(s)`);
  context.err(
    `❌ prose scripts: ${report.findings.length} line(s) of documents or comments are not in the scripts this repository declares in rules.proseScripts`,
  );
  return 1;
}

export const runProseScripts: CliCommand = async (context) => {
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
      `prose-scripts does not accept ${[...unsupported, ...(unknown === undefined ? [] : [unknown])].join(', ')}\n${USAGE}`,
      2,
    );
  if (staged && context.paths.length > 0)
    return refuse(context, `--staged takes no paths\n${USAGE}`, 2);
  const root = context.options.get('--root');
  try {
    const directory = root === undefined ? context.cwd : resolvePath(context, root);
    const scripts = (await readPassport(directory))?.rules?.proseScripts;
    if (scripts === undefined) {
      context.out(
        '· prose scripts: .passport.json declares no rules.proseScripts, so nothing is checked',
      );
      return 0;
    }
    const report = await inspectProseScripts({
      scripts,
      root: directory,
      staged,
      ...(context.paths.length === 0 ? {} : { paths: context.paths }),
    });
    if (!context.options.has('--json')) return sayProseScripts(context, report);
    context.out(JSON.stringify(report, null, 2));
    return report.status === 'clean' ? 0 : 1;
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
};
