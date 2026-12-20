#!/usr/bin/env -S bun --no-env-file
import path from 'node:path';
import { failureDescriptions } from '../release/src/terminal/failure-text.ts';
import {
  type DevkitPrismaGenerateOutput,
  generatePrismaClient,
} from './prisma/generate.ts';

export const PRISMA_USAGE = [
  'Usage: devkit prisma generate [--check] [--force] [--cwd <dir>] [--schema <path>] [--config <path>] [--json]',
  '',
  'Watch-safe Prisma client generation with a gitignored fingerprint inside the generated output directory.',
  '',
  'Options:',
  '  --check            Verify that the generated Prisma client matches schema, generators, and tsconfig (no writes).',
  '  --force            Regenerate even when the fingerprint matches.',
  '  --cwd <dir>        Working directory or database package root (default: current directory).',
  '  --schema <path>    Explicit Prisma schema file or directory path.',
  '  --config <path>    Explicit Prisma config file path used to locate the schema.',
  '  --json             Emit structured JSON output (devkit-prisma-generate/v1).',
  '  -h, --help         Show this help text.',
].join('\n');

class PrismaCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrismaCliUsageError';
  }
}

export type ParsedPrismaCliArgs =
  | { readonly kind: 'help' }
  | {
      readonly kind: 'generate';
      readonly cwd: string;
      readonly schema?: string;
      readonly config?: string;
      readonly check: boolean;
      readonly force: boolean;
      readonly json: boolean;
    };

function requireFlagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith('-')) {
    throw new PrismaCliUsageError(`${flag} requires a value`);
  }
  return value;
}

export function parsePrismaCliArgs(
  args: readonly string[],
  defaultCwd: string = process.cwd(),
): ParsedPrismaCliArgs {
  if (
    args.length === 0 ||
    args[0] === '--help' ||
    args[0] === '-h' ||
    args[0] === 'help'
  ) {
    return { kind: 'help' };
  }
  const [subcommand, ...rest] = args;
  if (subcommand !== 'generate') {
    throw new PrismaCliUsageError(`unknown prisma subcommand "${subcommand}"`);
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    return { kind: 'help' };
  }

  let cwd = defaultCwd;
  let schema: string | undefined;
  let config: string | undefined;
  let check = false;
  let force = false;
  let json = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token) continue;
    if (token === '--check') {
      check = true;
      continue;
    }
    if (token === '--force') {
      force = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--cwd') {
      cwd = path.resolve(defaultCwd, requireFlagValue(rest, i, '--cwd'));
      i += 1;
      continue;
    }
    if (token === '--schema') {
      schema = requireFlagValue(rest, i, '--schema');
      i += 1;
      continue;
    }
    if (token === '--config') {
      config = requireFlagValue(rest, i, '--config');
      i += 1;
      continue;
    }
    throw new PrismaCliUsageError(`unknown option "${token}"`);
  }

  if (check && force) {
    throw new PrismaCliUsageError('--check and --force cannot be used together');
  }

  return {
    kind: 'generate',
    cwd,
    ...(schema !== undefined ? { schema } : {}),
    ...(config !== undefined ? { config } : {}),
    check,
    force,
    json,
  };
}

export function formatPrismaGenerateReport(result: DevkitPrismaGenerateOutput): string {
  if (result.status === 'current') {
    return `Prisma client is current (${result.unchanged} files unchanged, digest ${result.inputDigest.slice(0, 12)})`;
  }
  if (result.status === 'generated') {
    return `Prisma client updated: ${result.written} written, ${result.removed} removed, ${result.unchanged} unchanged (digest ${result.inputDigest.slice(0, 12)})`;
  }
  return `Prisma client is ${result.status}: ${result.reason ?? 'out of sync with schema'}\nNext: devkit prisma generate`;
}

function describeFailure(error: unknown): string {
  return [...failureDescriptions(error, Number.POSITIVE_INFINITY)].join(
    '\n  caused by: ',
  );
}

/** Run `devkit prisma` and return the process exit code. */
export async function runPrismaCli(
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly stdout?: (line: string) => void;
    readonly stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  const stdout = options.stdout ?? ((line: string) => console.log(line));
  const stderr = options.stderr ?? ((line: string) => console.error(line));
  const defaultCwd = options.cwd ?? process.cwd();

  let parsed: ParsedPrismaCliArgs;
  try {
    parsed = parsePrismaCliArgs(args, defaultCwd);
  } catch (error) {
    if (error instanceof PrismaCliUsageError) {
      stderr(`${error.message}\n${PRISMA_USAGE}`);
      return 2;
    }
    throw error;
  }

  if (parsed.kind === 'help') {
    stdout(PRISMA_USAGE);
    return 0;
  }

  try {
    const result = await generatePrismaClient({
      cwd: parsed.cwd,
      ...(parsed.schema !== undefined ? { schema: parsed.schema } : {}),
      ...(parsed.config !== undefined ? { config: parsed.config } : {}),
      check: parsed.check,
      force: parsed.force,
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    if (parsed.json) {
      stdout(JSON.stringify(result, null, 2));
    } else {
      stdout(formatPrismaGenerateReport(result));
    }
    return result.status === 'current' || result.status === 'generated' ? 0 : 1;
  } catch (error) {
    stderr(describeFailure(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await runPrismaCli(Bun.argv.slice(2)));
}
