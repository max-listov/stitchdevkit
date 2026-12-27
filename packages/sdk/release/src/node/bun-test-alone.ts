import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { BUN_TEST_FILE, bunTestSelection, listBunTestFiles } from './bun-test-files.ts';
import { testFilesWords } from './bun-test-shard-count.ts';

/*
 * Test files that measure time or a disk are green on their own and red beside the shards of the
 * same run. `--alone` names them: they run after the shards, in one process, with nothing of the
 * run beside them.
 */

/** What the shards run, and what runs after them. */
export interface BunTestDeal {
  /** The command of the shards: the caller's own, or one that names every file left to them. */
  readonly argv: readonly [string, ...string[]];
  /** How many files the shards share, or `null` when that cannot be told. */
  readonly testFiles: number | null;
  readonly alone: {
    readonly argv: readonly [string, ...string[]];
    readonly files: number;
  } | null;
}

/** The real path of a file named by `--alone`, or a refusal: a name with a typo keeps nothing away. */
async function aloneFile(cwd: string, named: string): Promise<string> {
  const full = path.resolve(cwd, named);
  // tolerates: a path that is not there is refused below by name, whatever the reason it was not read.
  const isFile = (await stat(full).catch(() => null))?.isFile() ?? false;
  if (!isFile || !BUN_TEST_FILE.test(full))
    throw new Error(`run-alone-file-missing: --alone ${named} is not a test file here`);
  return await realpath(full);
}

/**
 * Part the files of a `bun test` command into those the shards share and those that run alone. A
 * file named alone that this command does not run is passed over, so one list serves a run of the
 * whole suite and a run of one folder.
 */
export async function dealBunTestFiles(input: {
  argv: readonly [string, ...string[]];
  cwd: string;
  alone?: readonly string[] | undefined;
}): Promise<BunTestDeal> {
  const { argv, cwd } = input;
  const files = await listBunTestFiles({ argv, cwd });
  const whole = { argv, testFiles: files?.length ?? null, alone: null };
  if (input.alone === undefined || input.alone.length === 0) return whole;
  const kept = new Set(
    await Promise.all(input.alone.map(async (named) => await aloneFile(cwd, named))),
  );
  const selection = bunTestSelection(argv);
  if (files === null || selection === null)
    throw new Error(
      'run-alone-files-unknown: --alone needs the list of test files, and this bun test command picks them in a way devkit run does not follow (--changed, --cwd, --config, [test] root or a flag it does not know)',
    );
  const together: string[] = [];
  const alone: string[] = [];
  for (const file of files)
    (kept.has(await realpath(file)) ? alone : together).push(
      `./${path.relative(cwd, file)}`,
    );
  if (alone.length === 0) return whole;
  const naming = (named: readonly string[]): [string, ...string[]] => [
    argv[0],
    argv[1] ?? 'test',
    ...selection.flags,
    ...named.toSorted(),
  ];
  return {
    argv: naming(together),
    testFiles: together.length,
    alone: { argv: naming(alone), files: alone.length },
  };
}

/** The line a run says when the shards are done and the files that run alone begin. */
export const aloneLine = (files: number): string =>
  `→ alone: ${testFilesWords(files)}, after the shards`;
