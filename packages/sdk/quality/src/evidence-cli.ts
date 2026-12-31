import path from 'node:path';
import { z } from 'zod';
import type { ProcessEnvironment } from './cli-context.ts';
import { checkEvidence } from './cli-evidence.ts';
import { buildTaskEvidence } from './evidence-build/build.ts';
import { EvidenceCollageSchema, makeCollage } from './evidence-collage/collage.ts';

const EVIDENCE_CLI_USAGE = [
  'Usage: devkit evidence <build|check|collage> [options]',
  '  devkit evidence build <task.md> [--keep-png] [--json]',
  '  devkit evidence check [paths...]',
  '  devkit evidence collage <proof.json> [--svg-only] [--json]',
].join('\n');

const BUILD_USAGE = `Usage: devkit evidence build <task.md> [--keep-png] [--json]
Finishes the draft \`<docs>/evidence/<task>/evidence.json\` lying beside its shots, and prints the \`## Evidence\` section.
A PNG or JPEG becomes a lossless WebP when that is smaller (--keep-png leaves it), a screen recording an mp4.`;

const CHECK_USAGE = `Usage: devkit evidence check [paths...]
Checks what \`devkit quality evidence\` checks, in a project of any DevKit version, and writes nothing.
A path is a repository, its documents, one evidence folder, or a task: a task is also asked for what its evidence claims to prove.`;

const COLLAGE_USAGE = `Usage: devkit evidence collage <proof.json> [--svg-only] [--json]
Puts each pair of pictures side by side, and all of them on one sheet.
  { "title": "…", "labels": { "before": "…", "after": "…" }, "pairs": [{ "name": "…", "viewport": "390x844", "before": "before.png", "after": "after.png" }] }`;

const EvidenceBuildOutputSchema = z.strictObject({
  schema: z.literal('evidence-build/v1'),
  folder: z.string(),
  manifest: z.string(),
  round: z.string(),
  notes: z.array(z.string()),
  section: z.string(),
});

/** `devkit evidence --json`. */
export const DevkitEvidenceOutputSchema = z.union([
  EvidenceBuildOutputSchema,
  EvidenceCollageSchema,
]);

interface EvidenceCliIo {
  readonly cwd: string;
  readonly environment: ProcessEnvironment;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** The one file an operation is about and its switches, or what is wrong with them. */
function readArguments(
  args: readonly string[],
  known: readonly string[],
): { readonly file: string; readonly given: ReadonlySet<string> } | string {
  const given = new Set(args.filter((arg) => arg.startsWith('-')));
  const files = args.filter((arg) => !arg.startsWith('-'));
  const foreign = [...given].find((arg) => !known.includes(arg));
  if (foreign !== undefined) return `unknown option ${foreign}`;
  const [file] = files;
  return file === undefined || files.length > 1
    ? 'one file is asked for'
    : { file, given };
}

async function runBuild(args: readonly string[], io: EvidenceCliIo): Promise<number> {
  const asked = readArguments(args, ['--keep-png', '--json']);
  if (typeof asked === 'string') {
    io.err(`${asked}\n${BUILD_USAGE}`);
    return 2;
  }
  const built = await buildTaskEvidence(path.resolve(io.cwd, asked.file), {
    keepStills: asked.given.has('--keep-png'),
  });
  if (asked.given.has('--json')) {
    io.out(JSON.stringify({ schema: 'evidence-build/v1', ...built }, null, 2));
    return 0;
  }
  for (const note of built.notes) io.err(note);
  io.err(`✅ evidence: round ${built.round} is in ${built.manifest}\n`);
  io.out(built.section);
  return 0;
}

async function runCollage(args: readonly string[], io: EvidenceCliIo): Promise<number> {
  const asked = readArguments(args, ['--svg-only', '--json']);
  if (typeof asked === 'string') {
    io.err(`${asked}\n${COLLAGE_USAGE}`);
    return 2;
  }
  const collage = await makeCollage(path.resolve(io.cwd, asked.file), {
    environment: io.environment,
    svgOnly: asked.given.has('--svg-only'),
  });
  const drawn = [...collage.pairs.map(({ compare }) => compare), collage.sheet];
  if (asked.given.has('--json')) io.out(JSON.stringify(collage, null, 2));
  else for (const { png, svg } of drawn) io.out(png ?? svg);
  const missing = drawn.filter(({ pngError }) => pngError !== null);
  for (const { svg, pngError } of missing) io.err(`❌ ${svg} has no PNG: ${pngError}`);
  return missing.length === 0 ? 0 : 1;
}

async function runCheck(args: readonly string[], io: EvidenceCliIo): Promise<number> {
  const foreign = args.find((arg) => arg.startsWith('-'));
  if (foreign !== undefined) {
    io.err(`unknown option ${foreign}\n${CHECK_USAGE}`);
    return 2;
  }
  return await checkEvidence({ paths: args, cwd: io.cwd, out: io.out, err: io.err });
}

const OPERATIONS = new Map([
  ['build', { run: runBuild, usage: BUILD_USAGE }],
  ['check', { run: runCheck, usage: CHECK_USAGE }],
  ['collage', { run: runCollage, usage: COLLAGE_USAGE }],
]);

/** Run `devkit evidence <build|check|collage>` and return the process exit code. */
export async function runEvidenceCli(
  args: readonly string[],
  io: EvidenceCliIo,
): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined || ['help', '--help', '-h'].includes(name)) {
    io.out(EVIDENCE_CLI_USAGE);
    return 0;
  }
  const operation = OPERATIONS.get(name);
  if (operation === undefined) {
    io.err(`Unknown evidence operation "${name}".\n${EVIDENCE_CLI_USAGE}`);
    return 2;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    io.out(operation.usage);
    return 0;
  }
  try {
    return await operation.run(rest, io);
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
