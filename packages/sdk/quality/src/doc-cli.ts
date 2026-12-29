import path from 'node:path';
import { z } from 'zod';
import {
  formatDocumentBlockFinding,
  inspectDocumentBlocks,
} from './document-blocks-files.ts';
import {
  attachDocumentMedia,
  type DocumentMediaDiskOptions,
  DocumentMediaError,
  findDocumentRepositoryRoot,
  formatDocumentLinkFinding,
  formatDocumentMediaFinding,
  inspectDocumentLinks,
  inspectDocumentMedia,
} from './document-media-files.ts';
import {
  describeLiveNumbers,
  formatLiveNumberFinding,
  inspectLiveNumbers,
} from './live-numbers-check.ts';

const DOC_USAGE = [
  'Usage: devkit doc <check|attach> [options]',
  '  devkit doc check [paths...] [--documentation-roots <a,b>] [--public-prefix <prefix>] [--public-root <dir>] [--json]',
  '  devkit doc attach <document.md> <media-file...> [--caption <text>] [--compare] [--json]',
].join('\n');

const CHECK_USAGE =
  'Usage: devkit doc check [paths...] [--documentation-roots <a,b>] [--public-prefix <prefix>] [--public-root <dir>] [--json]';

const ATTACH_USAGE =
  'Usage: devkit doc attach <document.md> <media-file...> [--caption <text>] [--compare] [--json]';

const DevkitDocCheckOutputSchema = z.strictObject({
  schema: z.literal('document-check/v1'),
  checkedFiles: z.number().int().nonnegative(),
  blocks: z.array(
    z.strictObject({
      file: z.string(),
      line: z.number().int().positive(),
      lang: z.string(),
      message: z.string(),
    }),
  ),
  media: z.array(
    z.strictObject({
      file: z.string(),
      line: z.number().int().positive(),
      src: z.string(),
      message: z.string(),
    }),
  ),
  links: z.array(
    z.strictObject({
      file: z.string(),
      line: z.number().int().positive(),
      target: z.string(),
      message: z.string(),
    }),
  ),
  /** Live numbers whose names nobody knows, and why the names were not checked when they were not. */
  liveNumbers: z.strictObject({
    count: z.number().int().nonnegative(),
    unknown: z.array(
      z.strictObject({
        file: z.string(),
        line: z.number().int().positive(),
        name: z.string(),
        message: z.string(),
      }),
    ),
    notChecked: z.string().nullable(),
  }),
  findingsCount: z.number().int().nonnegative(),
});

const DevkitDocAttachOutputSchema = z.strictObject({
  schema: z.literal('document-attach/v1'),
  doc: z.string(),
  dir: z.string(),
  attached: z.array(
    z.strictObject({
      file: z.string(),
      path: z.string(),
      markdown: z.string(),
      reused: z.boolean(),
    }),
  ),
  markdown: z.string(),
});

/** Combined structured output schema for `devkit doc --json`. */
export const DevkitDocOutputSchema = z.union([
  DevkitDocCheckOutputSchema,
  DevkitDocAttachOutputSchema,
]);

interface DocCliIo {
  readonly cwd?: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

function parseDocCheckArgs(args: readonly string[]): {
  readonly help: boolean;
  readonly json: boolean;
  readonly documentationRoots?: string[];
  readonly publicMedia?: DocumentMediaDiskOptions;
  readonly targets: string[];
} {
  let help = false;
  let json = false;
  let documentationRoots: string[] | undefined;
  let publicPrefix: string | undefined;
  let publicRoot: string | undefined;
  const targets: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      help = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--documentation-roots') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new DocumentMediaError(
          'document-check-invalid-arg',
          '--documentation-roots requires a comma-separated value',
        );
      }
      documentationRoots = value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      index += 1;
    } else if (token === '--public-prefix') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new DocumentMediaError(
          'document-check-invalid-arg',
          '--public-prefix requires a path prefix (for example /img/)',
        );
      }
      publicPrefix = value;
      index += 1;
    } else if (token === '--public-root') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new DocumentMediaError(
          'document-check-invalid-arg',
          '--public-root requires a directory path',
        );
      }
      publicRoot = value;
      index += 1;
    } else if (token.startsWith('-')) {
      throw new DocumentMediaError(
        'document-check-unknown-option',
        `doc check does not accept ${token}`,
      );
    } else {
      targets.push(token);
    }
  }

  const publicMedia: DocumentMediaDiskOptions | undefined =
    publicPrefix !== undefined || publicRoot !== undefined
      ? {
          ...(publicPrefix !== undefined ? { publicPrefix } : {}),
          ...(publicRoot !== undefined ? { publicRoot } : {}),
        }
      : undefined;

  return {
    help,
    json,
    ...(documentationRoots !== undefined ? { documentationRoots } : {}),
    ...(publicMedia !== undefined ? { publicMedia } : {}),
    targets,
  };
}

function parseDocAttachArgs(args: readonly string[]): {
  readonly help: boolean;
  readonly json: boolean;
  readonly caption?: string;
  readonly compare: boolean;
  readonly positionals: string[];
} {
  let help = false;
  let json = false;
  let caption: string | undefined;
  let compare = false;
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      help = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--compare') {
      compare = true;
    } else if (token === '--caption') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new DocumentMediaError(
          'document-attach-invalid-arg',
          '--caption requires a text value',
        );
      }
      caption = value;
      index += 1;
    } else if (token.startsWith('-')) {
      throw new DocumentMediaError(
        'document-attach-unknown-option',
        `doc attach does not accept ${token}`,
      );
    } else {
      positionals.push(token);
    }
  }

  return {
    help,
    json,
    ...(caption !== undefined ? { caption } : {}),
    compare,
    positionals,
  };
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
    return 2;
  }
  if (parsed.help) {
    io.stdout(CHECK_USAGE);
    return 0;
  }

  const firstTarget = parsed.targets[0];
  const root =
    (firstTarget !== undefined
      ? await findDocumentRepositoryRoot(path.resolve(cwd, firstTarget))
      : null) ??
    (await findDocumentRepositoryRoot(cwd)) ??
    cwd;
  const normalizedTargets = parsed.targets.map((target) => {
    const abs = path.resolve(cwd, target);
    const rel = path.relative(root, abs);
    return rel === '' ? '.' : rel;
  });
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
    const sharedInput = {
      root,
      ...(normalizedTargets.length > 0 ? { targets: normalizedTargets } : {}),
      ...(parsed.documentationRoots !== undefined
        ? { documentationRoots: parsed.documentationRoots }
        : {}),
    };
    const [blocksReport, mediaReport, linksReport, liveReport] = await Promise.all([
      inspectDocumentBlocks(sharedInput),
      inspectDocumentMedia({
        ...sharedInput,
        ...(publicMedia !== undefined ? { publicMedia } : {}),
      }),
      inspectDocumentLinks(sharedInput),
      inspectLiveNumbers({ ...sharedInput, environment: null }),
    ]);
    const findingsCount =
      blocksReport.findings.length +
      mediaReport.findings.length +
      linksReport.findings.length +
      liveReport.findings.length;
    const checkedFiles = Math.max(
      blocksReport.checkedFiles,
      mediaReport.checkedFiles,
      linksReport.checkedFiles,
    );

    if (parsed.json) {
      const payload = DevkitDocCheckOutputSchema.parse({
        schema: 'document-check/v1',
        checkedFiles,
        blocks: blocksReport.findings,
        media: mediaReport.findings,
        links: linksReport.findings,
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

    if (liveReport.notChecked !== null) io.stderr(`⚠️ ${describeLiveNumbers(liveReport)}`);
    if (findingsCount > 0) {
      for (const finding of blocksReport.findings) {
        io.stderr(formatDocumentBlockFinding(finding));
      }
      for (const finding of mediaReport.findings) {
        io.stderr(formatDocumentMediaFinding(finding));
      }
      for (const finding of linksReport.findings) {
        io.stderr(formatDocumentLinkFinding(finding));
      }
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
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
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

/** Run `devkit doc <check|attach>` and return the process exit code. */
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
  if (subcommand === 'attach') return await runDocAttachCommand(rest, io);
  io.stderr(`Unknown doc subcommand "${subcommand}".\n${DOC_USAGE}`);
  return 2;
}
