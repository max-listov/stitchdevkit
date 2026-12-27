import { type CliCommand, describeFailure, listOption, refuse } from './cli-context.ts';
import { exportDocumentBlockJsonSchemas } from './document-blocks/check.ts';
import { declaredDocumentBlocks } from './document-blocks-declared.ts';
import {
  formatDocumentBlockFinding,
  inspectDocumentBlocks,
} from './document-blocks-files.ts';
import { readPassport } from './passport.ts';

const DOC_BLOCKS_USAGE =
  'Usage: devkit quality doc-blocks [paths...] [--documentation-roots <a,b>] [--schemas] [--json]';

const ALLOWED_OPTIONS = new Set([
  '--help',
  '--documentation-roots',
  '--schemas',
  '--json',
]);

/**
 * `doc-blocks [paths...]`: validate every built-in and declared fenced data block in Markdown documents
 * (and refuse retired `base-*` blocks), or emit the canonical JSON Schema catalogue with `--schemas`.
 */
export const runDocBlocks: CliCommand = async (context) => {
  if (context.options.has('--help') || context.paths.includes('--help')) {
    context.out(DOC_BLOCKS_USAGE);
    return 0;
  }
  for (const option of context.options.keys()) {
    if (!ALLOWED_OPTIONS.has(option)) {
      return refuse(context, `doc-blocks does not accept ${option}`, 2);
    }
  }
  if (context.options.has('--schemas')) {
    if (context.paths.length > 0 || context.options.has('--documentation-roots')) {
      return refuse(
        context,
        '--schemas cannot be combined with file paths or --documentation-roots',
        2,
      );
    }
    try {
      const declared = await declaredDocumentBlocks(
        context.cwd,
        await readPassport(context.cwd),
      );
      context.out(JSON.stringify(exportDocumentBlockJsonSchemas(declared), null, 2));
    } catch (error) {
      return refuse(context, describeFailure(error), 2);
    }
    return 0;
  }

  const explicitDocs = listOption(context, '--documentation-roots');
  let report: Awaited<ReturnType<typeof inspectDocumentBlocks>>;
  try {
    report = await inspectDocumentBlocks({
      root: context.cwd,
      ...(context.paths.length > 0 ? { targets: context.paths } : {}),
      ...(explicitDocs !== undefined ? { documentationRoots: explicitDocs } : {}),
    });
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }

  if (context.options.has('--json')) {
    context.out(
      JSON.stringify(
        {
          schema: 'document-blocks-check/v1',
          checkedFiles: report.checkedFiles,
          findings: report.findings,
        },
        null,
        2,
      ),
    );
    return report.findings.length === 0 ? 0 : 1;
  }

  if (report.findings.length > 0) {
    for (const finding of report.findings) {
      context.err(formatDocumentBlockFinding(finding));
    }
    context.err(
      `❌ doc-blocks: ${report.findings.length} finding(s) across ${report.checkedFiles} file(s)`,
    );
    return 1;
  }

  context.out(
    report.checkedFiles === 0
      ? '✅ doc-blocks: no markdown files found'
      : `✅ doc-blocks: ${report.checkedFiles} file(s) verified`,
  );
  return 0;
};
