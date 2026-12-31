import path from 'node:path';
import {
  type StepOutputObserver,
  type StepRefusalObserver,
  stepRefusalOf,
} from '../../src/step-output.ts';
import { docCheckStepOutput } from './doc-check-step.ts';
import {
  ATTACH_USAGE,
  CHECK_USAGE,
  DOC_USAGE,
  ID_USAGE,
  ORDER_USAGE,
  parseDocAttachArgs,
  parseDocCheckArgs,
  STATUS_USAGE,
} from './doc-cli-arguments.ts';
import {
  DevkitDocAttachOutputSchema,
  DevkitDocCheckOutputSchema,
} from './doc-cli-schema.ts';
import { documentIdLines, machineDocumentIdLines } from './doc-id-cli.ts';
import { documentOrderLines } from './doc-order-cli.ts';
import { documentStatusLines } from './doc-status-cli.ts';
import {
  formatDocumentBlockFinding,
  inspectDocumentBlocks,
} from './document-blocks-files.ts';
import {
  formatDocumentHeaderFinding,
  inspectDocumentHeaders,
} from './document-header.ts';
import { formatDocumentIdFinding, inspectDocumentIds } from './document-id.ts';
import {
  formatDocumentLinkFinding,
  inspectDocumentLinks,
} from './document-links-check.ts';
import {
  attachDocumentMedia,
  findDocumentRepositoryRoot,
  formatDocumentMediaFinding,
  inspectDocumentMedia,
} from './document-media-files.ts';
import {
  formatDocumentReviewFinding,
  inspectDocumentReviews,
} from './document-reviews.ts';
import {
  formatDocumentSectionFinding,
  inspectDocumentSections,
} from './document-sections-check.ts';
import {
  describeEarlierDocuments,
  formatDocumentStatusFinding,
  inspectDocumentStatuses,
} from './document-status.ts';
import {
  describeLiveNumbers,
  formatLiveNumberFinding,
  inspectLiveNumbers,
} from './live-numbers-check.ts';
import { formatWorkFileFinding, inspectWorkFiles } from './work-file-check.ts';

interface DocCliIo {
  readonly cwd?: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly onStepOutput?: StepOutputObserver;
  readonly onStepRefusal?: StepRefusalObserver;
}

/** The repository of the documents asked for, and their paths from its root. */
async function documentsAsked(cwd: string, parsed: ReturnType<typeof parseDocCheckArgs>) {
  const [firstTarget] = parsed.targets;
  const root =
    (firstTarget !== undefined
      ? await findDocumentRepositoryRoot(path.resolve(cwd, firstTarget))
      : null) ??
    (await findDocumentRepositoryRoot(cwd)) ??
    cwd;
  const targets = parsed.targets.map(
    (target) => path.relative(root, path.resolve(cwd, target)) || '.',
  );
  return {
    root,
    ...(targets.length > 0 ? { targets } : {}),
    ...(parsed.documentationRoots !== undefined
      ? { documentationRoots: parsed.documentationRoots }
      : {}),
  };
}

async function runDocStatusCommand(
  args: readonly string[],
  io: DocCliIo,
): Promise<number> {
  try {
    const parsed = parseDocCheckArgs(args, 'status');
    if (parsed.help) {
      io.stdout(STATUS_USAGE);
      return 0;
    }
    if (parsed.publicMedia !== undefined) {
      io.stderr(STATUS_USAGE);
      return 2;
    }
    const asked = await documentsAsked(path.resolve(io.cwd ?? process.cwd()), parsed);
    for (const line of await documentStatusLines(asked, parsed.json)) io.stdout(line);
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

async function runDocIdCommand(args: readonly string[], io: DocCliIo): Promise<number> {
  try {
    const parsed = parseDocCheckArgs(
      args.filter((token) => token !== '--write' && token !== '--machine'),
      'id',
    );
    if (parsed.help) {
      io.stdout(ID_USAGE);
      return 0;
    }
    if (parsed.publicMedia !== undefined) {
      io.stderr(ID_USAGE);
      return 2;
    }
    const cwd = path.resolve(io.cwd ?? process.cwd());
    const write = args.includes('--write');
    const ofMachine = args.includes('--machine');
    /* A repository is written on its own, by somebody who has looked at what it would change. */
    if (ofMachine && (write || parsed.targets.length > 0 || parsed.documentationRoots)) {
      io.stderr(ID_USAGE);
      return 2;
    }
    const { lines, wrong } = ofMachine
      ? await machineDocumentIdLines(cwd, parsed.json)
      : await documentIdLines(
          { ...(await documentsAsked(cwd, parsed)), write },
          parsed.json,
        );
    for (const line of lines) io.stdout(line);
    return wrong ? 1 : 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

async function runDocOrderCommand(
  args: readonly string[],
  io: DocCliIo,
): Promise<number> {
  try {
    const parsed = parseDocCheckArgs(
      args.filter((token) => token !== '--write'),
      'order',
    );
    if (parsed.help) {
      io.stdout(ORDER_USAGE);
      return 0;
    }
    if (parsed.publicMedia !== undefined) {
      io.stderr(ORDER_USAGE);
      return 2;
    }
    const asked = await documentsAsked(path.resolve(io.cwd ?? process.cwd()), parsed);
    const { lines, wrong } = await documentOrderLines(
      { ...asked, write: args.includes('--write') },
      parsed.json,
    );
    for (const line of lines) io.stdout(line);
    return wrong ? 1 : 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

async function runDocCheckCommand(
  args: readonly string[],
  io: DocCliIo,
): Promise<number> {
  const cwd = path.resolve(io.cwd ?? process.cwd());
  let parsed: ReturnType<typeof parseDocCheckArgs>;
  try {
    parsed = parseDocCheckArgs(args);
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    io.onStepRefusal?.(stepRefusalOf(error));
    return 2;
  }
  if (parsed.help) {
    io.stdout(CHECK_USAGE);
    return 0;
  }

  const publicMedia =
    parsed.publicMedia === undefined
      ? undefined
      : {
          ...(parsed.publicMedia.publicPrefix !== undefined
            ? { publicPrefix: parsed.publicMedia.publicPrefix }
            : {}),
          ...(parsed.publicMedia.publicRoot !== undefined
            ? { publicRoot: path.resolve(cwd, parsed.publicMedia.publicRoot) }
            : {}),
        };

  try {
    const sharedInput = await documentsAsked(cwd, parsed);
    const [
      blocksReport,
      mediaReport,
      linksReport,
      liveReport,
      sections,
      statusReport,
      reviews,
      everyHeader,
      ids,
      { findings: works },
    ] = await Promise.all([
      inspectDocumentBlocks(sharedInput),
      inspectDocumentMedia({
        ...sharedInput,
        ...(publicMedia !== undefined ? { publicMedia } : {}),
      }),
      inspectDocumentLinks(sharedInput),
      inspectLiveNumbers({ ...sharedInput, environment: null }),
      inspectDocumentSections(sharedInput),
      inspectDocumentStatuses(sharedInput),
      inspectDocumentReviews(sharedInput),
      inspectDocumentHeaders(sharedInput),
      inspectDocumentIds([sharedInput]),
      inspectWorkFiles(sharedInput),
    ]);
    /* A work whose header is not YAML is told once, by the reader that knows its fields. */
    const headers = everyHeader.filter(
      ({ file }) =>
        !works.some((work) => work.file === file && work.code === 'header-unreadable'),
    );
    const wrongWorks = works.filter(({ level }) => level === 'error');
    const findingsCount =
      blocksReport.findings.length +
      mediaReport.findings.length +
      linksReport.findings.length +
      liveReport.findings.length +
      sections.length +
      statusReport.findings.length +
      reviews.length +
      headers.length +
      ids.length +
      wrongWorks.length;
    const checkedFiles = Math.max(
      blocksReport.checkedFiles,
      mediaReport.checkedFiles,
      linksReport.checkedFiles,
    );

    io.onStepOutput?.(
      docCheckStepOutput(sharedInput.root, checkedFiles, [
        ...headers,
        ...blocksReport.findings,
        ...mediaReport.findings,
        ...linksReport.findings,
        ...sections,
        ...statusReport.findings,
        ...reviews,
        ...ids,
        ...wrongWorks,
        ...liveReport.findings,
      ]),
    );

    if (parsed.json) {
      const payload = DevkitDocCheckOutputSchema.parse({
        schema: 'document-check/v1',
        checkedFiles,
        blocks: blocksReport.findings,
        media: mediaReport.findings,
        links: linksReport.findings,
        linksNotChecked: linksReport.notChecked,
        headers,
        sections,
        statuses: statusReport.findings,
        reviews,
        ids,
        works,
        liveNumbers: {
          count: liveReport.numbers,
          unknown: liveReport.findings,
          notChecked: liveReport.notChecked,
        },
        findingsCount,
      });
      io.stdout(JSON.stringify(payload, null, 2));
      return findingsCount === 0 ? 0 : 1;
    }

    for (const link of linksReport.notChecked)
      io.stderr(`⚠️ ${formatDocumentLinkFinding(link)}`);
    if (liveReport.notChecked !== null) io.stderr(`⚠️ ${describeLiveNumbers(liveReport)}`);
    for (const work of works)
      if (work.level === 'warning') io.stderr(`⚠️ ${formatWorkFileFinding(work)}`);
    if (findingsCount > 0) {
      for (const finding of headers) io.stderr(formatDocumentHeaderFinding(finding));
      for (const finding of blocksReport.findings) {
        io.stderr(formatDocumentBlockFinding(finding));
      }
      for (const finding of mediaReport.findings) {
        io.stderr(formatDocumentMediaFinding(finding));
      }
      for (const finding of linksReport.findings) {
        io.stderr(formatDocumentLinkFinding(finding));
      }
      for (const finding of sections) io.stderr(formatDocumentSectionFinding(finding));
      for (const finding of statusReport.findings)
        io.stderr(formatDocumentStatusFinding(finding));
      for (const finding of reviews) io.stderr(formatDocumentReviewFinding(finding));
      for (const finding of ids) io.stderr(formatDocumentIdFinding(finding));
      for (const finding of wrongWorks) io.stderr(formatWorkFileFinding(finding));
      for (const finding of liveReport.findings) {
        io.stderr(formatLiveNumberFinding(finding));
      }
      io.stderr(
        `❌ doc check: ${findingsCount} finding(s) across ${checkedFiles} file(s)`,
      );
      return 1;
    }

    io.stdout(
      checkedFiles === 0
        ? '✅ doc check: no markdown files found'
        : `✅ doc check: ${checkedFiles} file(s) verified`,
    );
    const earlier = describeEarlierDocuments(statusReport);
    if (earlier !== null) io.stdout(`  ${earlier}`);
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    io.onStepRefusal?.(stepRefusalOf(error));
    return 2;
  }
}

async function runDocAttachCommand(
  args: readonly string[],
  io: DocCliIo,
): Promise<number> {
  const cwd = path.resolve(io.cwd ?? process.cwd());
  let parsed: ReturnType<typeof parseDocAttachArgs>;
  try {
    parsed = parseDocAttachArgs(args);
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (parsed.help) {
    io.stdout(ATTACH_USAGE);
    return 0;
  }
  const [rawDoc, ...rawSources] = parsed.positionals;
  if (rawDoc === undefined || rawSources.length === 0) {
    io.stderr(ATTACH_USAGE);
    return 2;
  }
  try {
    const result = await attachDocumentMedia({
      doc: path.resolve(cwd, rawDoc),
      sources: rawSources.map((source) => path.resolve(cwd, source)),
      ...(parsed.caption !== undefined ? { caption: parsed.caption } : {}),
      compare: parsed.compare,
    });
    if (parsed.json) {
      const payload = DevkitDocAttachOutputSchema.parse({
        schema: 'document-attach/v1',
        ...result,
      });
      io.stdout(JSON.stringify(payload, null, 2));
      return 0;
    }
    io.stdout(result.markdown);
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

/** Run `devkit doc <check|status|id|order|attach>` and return the process exit code. */
export async function runDocCli(args: readonly string[], io: DocCliIo): Promise<number> {
  const [subcommand, ...rest] = args;
  if (
    subcommand === undefined ||
    subcommand === '--help' ||
    subcommand === '-h' ||
    subcommand === 'help'
  ) {
    io.stdout(DOC_USAGE);
    return 0;
  }
  if (subcommand === 'check') return await runDocCheckCommand(rest, io);
  if (subcommand === 'status') return await runDocStatusCommand(rest, io);
  if (subcommand === 'id') return await runDocIdCommand(rest, io);
  if (subcommand === 'order') return await runDocOrderCommand(rest, io);
  if (subcommand === 'attach') return await runDocAttachCommand(rest, io);
  io.stderr(`Unknown doc subcommand "${subcommand}".\n${DOC_USAGE}`);
  return 2;
}
