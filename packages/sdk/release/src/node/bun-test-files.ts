import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';

/*
 * How many test files a `bun test` command runs, counted before it starts, so a sharded run
 * starts no more shards than it has files: Bun gives a shard past the last file nothing to run,
 * and an empty shard still pays a `bun test` start and its preload.
 *
 * The count follows Bun's discovery (Bun 1.4.5, measured): a positional argument that starts
 * with `./`, `../` or `/` (or is `.`/`..`) names a file or a directory, and once one does, the
 * other positionals filter nothing; otherwise every positional is a substring of the path,
 * relative to the working directory, of a file named `*.test.*`, `*_test.*`, `*.spec.*` or
 * `*_spec.*`, found under the working directory outside `node_modules` and hidden directories.
 * `pathIgnorePatterns` (the flag, else `bunfig.toml`) removes files by glob.
 *
 * What it cannot follow answers `null`, and the caller keeps the count it had: a flag it does not
 * know (it may take the next word), `--changed` (Git decides), `--cwd`, a `--config` and a
 * `[test] root`.
 */

/** A file Bun takes as a test, by its name. */
export const BUN_TEST_FILE = /[._](?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/u;

/** Flags of `bun test` that take the next word as their value when written without `=`. */
const VALUE_FLAGS = new Set([
  '--timeout',
  '--rerun-each',
  '--retry',
  '--seed',
  '--coverage-reporter',
  '--coverage-dir',
  '-t',
  '--test-name-pattern',
  '--reporter',
  '--reporter-outfile',
  '--max-concurrency',
  '--path-ignore-patterns',
  '--parallel-delay',
  '--shard',
  '--timings',
  '--preload',
  '-r',
  '--import',
  '--env-file',
  '--conditions',
  '--define',
  '-d',
  '--loader',
  '-l',
]);

/** Flags whose value is optional: the next word is theirs only when it is a number. */
const OPTIONAL_NUMBER_FLAGS = new Set(['--bail', '--parallel']);

const BOOLEAN_FLAGS = new Set([
  '--no-orphans',
  '-u',
  '--update-snapshots',
  '--todo',
  '--only',
  '--pass-with-no-tests',
  '--concurrent',
  '--randomize',
  '--coverage',
  '--dots',
  '--only-failures',
  '--isolate',
  '--no-isolate',
  '--test-worker',
  '--update-timings',
  '--smol',
  '--bun',
  '-b',
  '--silent',
  '--no-install',
  '--no-env-file',
  '--expose-gc',
]);

/** Flags that move discovery somewhere this count does not follow. */
const UNFOLLOWED_FLAGS = new Set(['--changed', '--cwd', '--config', '-c']);

const BunfigTestSchema = z.looseObject({
  test: z
    .looseObject({
      root: z.string().optional(),
      pathIgnorePatterns: z.union([z.string(), z.array(z.string())]).optional(),
    })
    .optional(),
});

interface BunTestSelection {
  paths: string[];
  filters: string[];
  ignorePatterns: string[] | null;
  /** The words that are neither: the flags, each with its value. */
  flags: string[];
}

const isPathArgument = (word: string): boolean =>
  word === '.' ||
  word === '..' ||
  word.startsWith('./') ||
  word.startsWith('../') ||
  word.startsWith('/');

/** The paths, filters, ignore patterns and flags of a `bun test` argv, or `null` when a flag is not followed. */
export function bunTestSelection(argv: readonly string[]): BunTestSelection | null {
  const selection: BunTestSelection = {
    paths: [],
    filters: [],
    ignorePatterns: null,
    flags: [],
  };
  let flags = true;
  for (let index = 2; index < argv.length; index += 1) {
    const word = argv[index] ?? '';
    if (flags && word === '--') {
      flags = false;
      continue;
    }
    if (!flags || !word.startsWith('-') || word === '-') {
      (isPathArgument(word) ? selection.paths : selection.filters).push(word);
      continue;
    }
    const from = index;
    const equals = word.indexOf('=');
    const name = equals === -1 ? word : word.slice(0, equals);
    if (UNFOLLOWED_FLAGS.has(name)) return null;
    let value: string | null = equals === -1 ? null : word.slice(equals + 1);
    if (value === null && VALUE_FLAGS.has(name)) {
      value = argv[index + 1] ?? null;
      index += 1;
    } else if (value === null && OPTIONAL_NUMBER_FLAGS.has(name)) {
      if (/^\d+$/u.test(argv[index + 1] ?? '')) index += 1;
    } else if (value === null && !BOOLEAN_FLAGS.has(name)) return null;
    else if (value !== null && !VALUE_FLAGS.has(name) && !OPTIONAL_NUMBER_FLAGS.has(name))
      return null;
    if (name === '--path-ignore-patterns' && value !== null)
      selection.ignorePatterns = [...(selection.ignorePatterns ?? []), value];
    selection.flags.push(...argv.slice(from, index + 1));
  }
  return selection;
}

/** What `bunfig.toml` in the working directory says about discovery, or `null` when it moves the root. */
async function bunfigIgnorePatterns(cwd: string): Promise<string[] | null> {
  const text = await readFile(path.join(cwd, 'bunfig.toml'), 'utf8').catch(
    // tolerates: no bunfig.toml is Bun's default discovery; any other read error is thrown.
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (text === null) return [];
  const test = BunfigTestSchema.parse(Bun.TOML.parse(text)).test;
  if (test?.root !== undefined) return null;
  const patterns = test?.pathIgnorePatterns ?? [];
  return typeof patterns === 'string' ? [patterns] : patterns;
}

/** Every file under `directory` Bun would take as a test, outside `node_modules` and hidden directories. */
async function testFilesUnder(directory: string): Promise<string[]> {
  const found: string[] = [];
  const pending = [directory];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const entry of await readdir(next, { withFileTypes: true })) {
      const full = path.join(next, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.'))
          pending.push(full);
      } else if (entry.isFile() && BUN_TEST_FILE.test(entry.name)) found.push(full);
    }
  }
  return found;
}

/** The test files `bun test` with this argv runs in `cwd`, or `null` when they cannot be told. */
export async function listBunTestFiles(input: {
  argv: readonly string[];
  cwd: string;
}): Promise<string[] | null> {
  const selection = bunTestSelection(input.argv);
  if (selection === null) return null;
  const configured = await bunfigIgnorePatterns(input.cwd);
  if (configured === null) return null;
  const ignores = (selection.ignorePatterns ?? configured).map((p) => new Bun.Glob(p));
  const kept = (file: string) => {
    const relative = path.relative(input.cwd, file);
    return !ignores.some((glob) => glob.match(relative));
  };
  if (selection.paths.length > 0) {
    const files = new Set<string>();
    for (const named of selection.paths) {
      const full = path.resolve(input.cwd, named);
      // tolerates: a path that does not exist runs nothing, as in Bun.
      const kind = await stat(full).catch(() => null);
      if (kind?.isFile()) files.add(await realpath(full));
      else if (kind?.isDirectory())
        for (const file of await testFilesUnder(full)) if (kept(file)) files.add(file);
    }
    return [...files];
  }
  const all = (await testFilesUnder(input.cwd)).filter(kept);
  if (selection.filters.length === 0) return all;
  return all.filter((file) => {
    const relative = path.relative(input.cwd, file);
    return selection.filters.some((filter) => relative.includes(filter));
  });
}
