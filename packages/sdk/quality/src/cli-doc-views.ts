import { type CliCommand, describeFailure, refuse } from './cli-context.ts';
import { documentBlockSample } from './document-blocks/sample.ts';
import { type DocumentViewReport, inspectDocumentViews } from './document-views.ts';
import { readPassport } from './passport.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

const USAGE = 'Usage: devkit quality doc-views [view...] [--sample] [--json]';
const OPTIONS = new Set(['--help', '--sample', '--json']);

/**
 * `doc-views [view...]`: whether every place where this program shows documents answers for every block, and
 * shows the sample document as it says. `--sample` prints that document.
 */
export const runDocViews: CliCommand = async (context) => {
  if (context.options.has('--help')) {
    context.out(USAGE);
    return 0;
  }
  for (const option of context.options.keys())
    if (!OPTIONS.has(option))
      return refuse(context, `doc-views does not accept ${option}`, 2);
  if (context.options.has('--sample')) {
    context.out(documentBlockSample());
    return 0;
  }
  let reports: DocumentViewReport[];
  try {
    reports = await inspectDocumentViews({
      root: context.cwd,
      passport: await readPassport(context.cwd),
      names: context.paths,
    });
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
  const red = reports.filter(({ findings }) => findings.length > 0);
  if (context.options.has('--json')) {
    context.out(JSON.stringify({ schema: 'document-views/v1', views: reports }, null, 2));
    return red.length === 0 ? 0 : 1;
  }
  for (const { view, findings } of red)
    for (const { block, message } of findings)
      context.err(`  ${view}: ${block} — ${message}`);
  for (const { view, notShown } of reports)
    if (notShown !== null)
      context.out(`   ${view}: the sample was not shown here, ${notShown}`);
  if (red.length > 0) {
    context.err(`❌ doc-views: ${red.map(({ view }) => view).join(', ')}`);
    return 1;
  }
  context.out(
    reports.length === 0
      ? `✅ doc-views: ${PASSPORT_FILE} declares no place that shows documents`
      : `✅ doc-views: ${reports.map(({ view }) => view).join(', ')}`,
  );
  return 0;
};
