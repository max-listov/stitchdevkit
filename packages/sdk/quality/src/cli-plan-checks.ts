import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { sha256Hex } from '../../src/canonical-json.ts';
import { statOrNull } from '../../src/fs-presence.ts';
import { resolveThroughExistingAncestor } from '../../src/path-ancestor.ts';
import {
  type CliCommand,
  type CliContext,
  CliExit,
  describeFailure,
  refuse,
  resolvePath,
} from './cli-context.ts';
import { inspectPlanNumbers, PlanNumbersDeclarationSchema } from './plan-numbers.ts';
import { blocksOfDocx, quotePagesOf } from './requirements-docx.ts';
import { writeRequirementsOutputs } from './requirements-output-pair.ts';
import { RequirementsTraceDeclarationSchema } from './requirements-trace-contract.ts';
import {
  inspectRequirementsTrace,
  readTraceEntries,
} from './requirements-trace-world.ts';
import { inspectStageScope, StageScopeDeclarationSchema } from './stage-scope.ts';

/**
 * The three checks a project points at its own plan, each read from one declaration:
 * `plan-numbers`, `requirements-trace` and `stage-scope`. The answer is the same in all
 * three: exit 0 clean, 1 with findings printed one per line, 2 for a declaration or a
 * file that could not be read, because that is not a verdict about the plan.
 */
async function declared<Schema extends z.ZodType>(
  context: CliContext,
  operation: string,
  schema: Schema,
): Promise<{ root: string; declaration: z.output<Schema> }> {
  const file = context.options.get('--declaration');
  if (file === undefined || context.paths.length > 1)
    return refuse(
      context,
      `Usage: devkit-quality ${operation} [root] --declaration <file>`,
      2,
    );
  const root = resolvePath(context, context.paths[0] ?? '.');
  try {
    const text = await readFile(path.resolve(root, file), 'utf8');
    return { root, declaration: schema.parse(JSON.parse(text)) };
  } catch (error) {
    return refuse(context, `${file}: ${describeFailure(error)}`, 2);
  }
}

async function report<Result extends { findings: string[] }>(
  context: CliContext,
  inspect: () => Promise<Result>,
  pass: (result: Result) => string,
): Promise<number> {
  let result: Result;
  try {
    result = await inspect();
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
  for (const finding of result.findings) context.err(finding);
  if (result.findings.length > 0) {
    context.err(`${result.findings.length} findings`);
    return 1;
  }
  context.out(pass(result));
  return 0;
}

export const runPlanNumbers: CliCommand = async (context) => {
  const { root, declaration } = await declared(
    context,
    'plan-numbers',
    PlanNumbersDeclarationSchema,
  );
  return report(
    context,
    () => inspectPlanNumbers(root, declaration),
    ({ tasks, open }) =>
      `plan numbers agree with the graph: ${tasks} tasks, ${open} open`,
  );
};

export const runRequirementsTrace: CliCommand = async (context) => {
  const { root, declaration } = await declared(
    context,
    'requirements-trace',
    RequirementsTraceDeclarationSchema,
  );
  return report(
    context,
    () => inspectRequirementsTrace(root, declaration),
    ({ traced, blocks, entries }) =>
      `${traced}/${blocks} blocks traced, ${entries} entries`,
  );
};

export const runStageScope: CliCommand = async (context) => {
  const { root, declaration } = await declared(
    context,
    'stage-scope',
    StageScopeDeclarationSchema,
  );
  return report(
    context,
    () => inspectStageScope(root, declaration),
    ({ files }) => `${files} files inside the stage of ${declaration.stage.task}`,
  );
};

/**
 * `requirements-index <docx> --index <file> --pages <file> [--trace <directory>]`: the two files
 * the trace reads. A page break inside a block needs the quotes of the trace to place, so without
 * `--trace` the block is only named.
 */
export const runRequirementsIndex: CliCommand = async (context) => {
  const source = context.paths[0];
  const index = context.options.get('--index');
  const pages = context.options.get('--pages');
  if (source === undefined || index === undefined || pages === undefined)
    return refuse(
      context,
      'Usage: devkit-quality requirements-index <docx> --index <file> --pages <file> [--id-prefix <prefix>] [--trace <directory>]',
      2,
    );
  try {
    const canonicalSource = await resolveThroughExistingAncestor(
      resolvePath(context, source),
    );
    const canonicalIndex = await resolveThroughExistingAncestor(
      resolvePath(context, index),
    );
    const canonicalPages = await resolveThroughExistingAncestor(
      resolvePath(context, pages),
    );
    if (canonicalSource === canonicalIndex)
      return refuse(
        context,
        `index output ${index} resolves to the input document ${source}`,
        2,
      );
    if (canonicalSource === canonicalPages)
      return refuse(
        context,
        `pages output ${pages} resolves to the input document ${source}`,
        2,
      );
    if (canonicalIndex === canonicalPages)
      return refuse(
        context,
        `index output ${index} and pages output ${pages} resolve to the same path`,
        2,
      );
    const indexStat = await statOrNull(canonicalIndex);
    if (indexStat?.isDirectory())
      return refuse(context, `index output ${index} is a directory`, 2);
    const pagesStat = await statOrNull(canonicalPages);
    if (pagesStat?.isDirectory())
      return refuse(context, `pages output ${pages} is a directory`, 2);
    const bytes = await readFile(canonicalSource);
    const blocks = blocksOfDocx(bytes, context.options.get('--id-prefix') ?? 'R');
    const trace = context.options.get('--trace');
    const quotePages =
      trace === undefined
        ? {}
        : quotePagesOf(blocks, await readTraceEntries(resolvePath(context, trace)));
    const indexPayload = `${JSON.stringify(
      {
        schemaVersion: 1,
        source: path.basename(source),
        sha256: sha256Hex(bytes),
        blocks: blocks.map(({ id, section, kind, text }) => ({
          id,
          section,
          kind,
          text,
        })),
      },
      null,
      2,
    )}\n`;
    const pagesPayload = `${JSON.stringify(
      {
        pages: Object.fromEntries(blocks.map(({ id, page }) => [id, page])),
        ...(Object.keys(quotePages).length > 0 ? { quotePages } : {}),
      },
      null,
      2,
    )}\n`;
    await writeRequirementsOutputs({
      indexPath: canonicalIndex,
      pagesPath: canonicalPages,
      indexLabel: index,
      pagesLabel: pages,
      indexPayload,
      pagesPayload,
      pagesMode: pagesStat === null ? 0o644 : pagesStat.mode & 0o777,
    });
    const split = blocks.filter((block) => block.breaks.length > 0);
    context.out(`${blocks.length} blocks`);
    if (trace === undefined)
      for (const block of split)
        context.out(
          `${block.id} lies on two pages: a quote past offset ${block.breaks.join(', ')} belongs in quotePages`,
        );
    return 0;
  } catch (error) {
    if (error instanceof CliExit) throw error;
    return refuse(context, `${source}: ${describeFailure(error)}`, 2);
  }
};
