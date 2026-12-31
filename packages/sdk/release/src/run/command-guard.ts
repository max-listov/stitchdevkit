import { access } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commandsOf, stripLeadingPrefixes } from '../../../src/doctor-run-queue-shell.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { programNameOf } from '../../../src/process-names.ts';

/**
 * A bare compiler in a tree that checks its types in common, refused before it starts.
 *
 * It takes no place, so the line cannot hold it back: beside the common checks a dozen of them brought a
 * machine of 18 processors to a load of 223. The program an agent works in asks before each command of its
 * shell (`PreToolUse`), and `devkit run guard` answers it.
 */
const COMPILERS = new Set(['tsc', 'tsgo']);
/** They read no program, so they cost nothing. */
const ASKS_ONLY = new Set([
  '--version',
  '-v',
  '--help',
  '-h',
  '--all',
  '--init',
  '--showConfig',
]);
/** They start the program named after them, with their own flags and a time between. */
const STARTERS = new Set([
  'npx',
  'pnpm',
  'yarn',
  'exec',
  'time',
  'timeout',
  'gtimeout',
  'nice',
]);
const OF_A_STARTER = /^(?:-.*|\d+[smh]?)$/u;
const COMMON_CHECK = path.join('scripts', 'typecheck.ts');

const HookSchema = z.object({
  cwd: z.string().min(1).optional(),
  tool_input: z.object({ command: z.string() }),
});

/** The nearest tree above a directory that has a common check of its types, or `null`. */
async function treeWithCommonCheck(directory: string): Promise<string | null> {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    const found = await orNullWhenAbsent(async () => {
      await access(path.join(current, COMMON_CHECK));
      return current;
    });
    if (found !== null) return found;
    if (path.dirname(current) === current) return null;
  }
}

const compilerIn = (words: readonly string[]): string | null => {
  const nameOf = (word: string) => programNameOf(word).replace(/\.[cm]?js$/u, '');
  const at = words.findIndex(
    (word) => !STARTERS.has(nameOf(word)) && !OF_A_STARTER.test(word),
  );
  const [program = '', ...rest] = at < 0 ? [] : stripLeadingPrefixes(words.slice(at));
  const name = nameOf(program);
  const asksOnly = rest.some((word) => ASKS_ONLY.has(word));
  return COMPILERS.has(name) && !asksOnly ? name : null;
};

/** Why a command of the shell does not start, or `null`. */
export async function bareCompilerRefusal(
  command: string,
  cwd: string,
): Promise<string | null> {
  let directory = cwd;
  for (const words of commandsOf(['bash', '-c', command])) {
    const [program, target] = words;
    if (program === 'cd' && target !== undefined) {
      directory = path.resolve(directory, target);
      continue;
    }
    const compiler = compilerIn(words);
    if (compiler === null) continue;
    const tree = await treeWithCommonCheck(directory);
    if (tree !== null)
      return `run-bare-compiler: this tree checks its types in common; run \`bun ${COMMON_CHECK}\` in ${tree} and not ${compiler}`;
  }
  return null;
}

/** What the hook of a shell command answers: the refusal, or `null` for a command that may start. */
export async function guardHookRefusal(
  hook: string,
  fallbackCwd: string,
): Promise<string | null> {
  const read = HookSchema.safeParse(parseJsonOrNull(hook));
  /* A call of another tool is no command of a shell. */
  if (!read.success) return null;
  return await bareCompilerRefusal(
    read.data.tool_input.command,
    read.data.cwd ?? fallbackCwd,
  );
}
