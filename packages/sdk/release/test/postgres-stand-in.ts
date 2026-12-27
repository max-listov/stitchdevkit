import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandSpec } from '../../src/command.ts';
import {
  createPostgresMaintenance,
  type PostgresMaintenanceDeclaration,
} from '../src/adapters/postgres-maintenance.ts';

const tempRoot = temporaryRoots();

export const SHA = 'a'.repeat(40);
/** The repository's synthetic credential pair, so the public-surface gate reads it as one. */
export const URL_WITH_SECRET =
  'postgresql://example-user:example-password@db.invalid:6543/product?sslmode=require';
export const PENDING = '20260102000000_add_status';

interface Call {
  program: string;
  args: string[];
  environment: Record<string, string>;
  stdin: string;
}
type Answer = { exitCode?: number; stdout?: string; stderr?: string };

/** The client programs as a script answers them; every call is kept for the assertion. */
export function standIn(answer: (call: Call) => Answer | Promise<Answer>) {
  const calls: Call[] = [];
  const run = async (spec: CommandSpec) => {
    const [program = '', ...args] = spec.argv;
    const call: Call = {
      program: path.basename(program),
      args,
      environment: spec.environment === 'ambient' ? {} : { ...spec.environment.declared },
      stdin: 'stdin' in spec && spec.stdin ? new TextDecoder().decode(spec.stdin) : '',
    };
    calls.push(call);
    const reply = await answer(call);
    return {
      exitCode: reply.exitCode ?? 0,
      signal: null,
      descendantsStopped: false,
      stdout: new TextEncoder().encode(reply.stdout ?? ''),
      stderr: new TextEncoder().encode(reply.stderr ?? ''),
    };
  };
  return { run, calls };
}

/** Where a stand-in pg_dump writes: the `--file=` its arguments name. */
export function dumpTarget(call: Call): string | undefined {
  return call.args.find((arg) => arg.startsWith('--file='))?.slice('--file='.length);
}

export const LISTING = `;\n; Archive created\n;\n219; 1259 16385 TABLE public accounts owner
3472; 0 16385 TABLE DATA public accounts owner\n`;

/** pg_dump writes `dumpBytes` to its `--file`; pg_restore lists `listing`. */
export function dumpingStandIn(options: { dumpBytes?: string; listing?: string } = {}) {
  return standIn(async (call) => {
    if (call.program === 'pg_dump') {
      const file = dumpTarget(call);
      if (file) await writeFile(file, options.dumpBytes ?? 'PGDMP custom bytes');
      return {};
    }
    if (call.program === 'pg_restore') return { stdout: options.listing ?? LISTING };
    return { exitCode: 2, stderr: `unexpected ${call.program}` };
  });
}

/** A maintenance over a private root, with one pending migration and the secret URL. */
export async function setupPostgresMaintenance(
  run: PostgresMaintenanceDeclaration['run'],
  extra: Partial<PostgresMaintenanceDeclaration> = {},
) {
  const root = await tempRoot('postgres-maintenance-');
  const maintenance = createPostgresMaintenance({
    connectionVariable: 'DATABASE_URL',
    backupDirectory: (context) => path.join(context.stateRoot, 'backups'),
    prismaMigrations: { directory: 'db/migrations' },
    ...(run ? { run } : {}),
    ...extra,
  });
  const context = {
    sha: SHA,
    releaseRoot: path.join(root, 'release'),
    stateRoot: path.join(root, 'state'),
    environment: { DATABASE_URL: URL_WITH_SECRET },
    pendingMigrations: [PENDING],
  };
  return { root, maintenance, context };
}

/** The `code` a refusal carries, or `resolved`; an error without a code is rethrown. */
export async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error && 'code' in error) return String(error.code);
    throw error;
  }
  return 'resolved';
}
