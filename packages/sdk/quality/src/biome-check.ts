import { z } from 'zod';
import {
  crossingRules,
  readBiomeConfiguration,
  readRage,
  settingsDigest,
} from './biome-inputs.ts';
import type { CheckMemory } from './check-memory.ts';
import { askProjectBiome, projectBiome, runProjectBiome } from './cli-check-policy.ts';
import type { CliContext } from './cli-context.ts';

/*
 * Biome over the tree, without the files it has already found clean.
 *
 * Most rules judge a file by itself, so a file nobody changed is clean while the rules are the same ones. A few
 * read other files, and those are asked of the whole tree each time. What is remembered is only that nothing was
 * found: at the first word of a problem Biome is run over everything, and what it says then is the answer.
 */

const CHECK = ['check', '--error-on-warnings'];
/** From so many changed files on the whole tree is as quick. */
const MOST_CHANGED_PART = 0.5;
/** Paths in one command line. */
const MOST_PATHS = 4_000;

/** A suppression that names one rule, or a plugin, stands for that alone; one of a group or of `lint` for all. */
const ONE_RULE = /^lint\/(?:plugin(?:\/.*)?|\w+\/(\w+))$/;

/** Whether a comment may silence a rule that reads other files: it is idle or not by what those say. */
const maySilence = (suppression: string, crossing: ReadonlySet<string>): boolean => {
  if (!/^lint(?:\/|$)/.test(suppression)) return false;
  const named = ONE_RULE.exec(suppression);
  return named === null || (named[1] !== undefined && crossing.has(named[1]));
};

interface Question {
  /** What every file is judged by. */
  readonly way: readonly string[];
  /** The same with every file. */
  readonly whole: readonly string[];
  readonly files: ReadonlyMap<string, string>;
  /** The rules to ask of the whole tree, or `null` when the files cannot be judged apart. */
  readonly crossing: readonly string[] | null;
  readonly readsIgnored: boolean;
}

/** What to ask the memory, or `null` when something the answer depends on cannot be told. */
async function questionOf(
  memory: CheckMemory,
  root: string,
  biome: string,
): Promise<Question | null> {
  const configuration = readBiomeConfiguration(root, memory.tree);
  if (configuration === null) return null;
  const said = await askProjectBiome(root, biome, ['rage', '--linter']);
  const rage = said === null ? null : readRage(said);
  if (rage === null) return null;
  const { readsIgnored } = configuration;
  const ignored = readsIgnored ? await memory.part('ignored') : null;
  if (readsIgnored && ignored === null) return null;
  const trees = ignored === null ? [memory.tree] : [memory.tree, ignored];
  const all = trees.flatMap((tree) => [...tree.files]);
  const crossing = await crossingRules(
    memory,
    rage.version,
    [...rage.rules, ...configuration.partRules],
    async (rule) => (await askProjectBiome(root, biome, ['explain', rule])) ?? '',
  );
  const names = new Set(crossing ?? []);
  const apart =
    crossing !== null &&
    !all.some(([, { suppressions }]) =>
      suppressions.some((one) => maySilence(one, names)),
    );
  const way = [
    rage.version,
    rage.rules.join(),
    configuration.digest,
    settingsDigest(...trees),
  ];
  return {
    way,
    whole: [...way, memory.installed, ...trees.map(({ digest }) => digest)],
    files: new Map(all.map(([file, { content }]) => [file, content])),
    crossing: apart ? crossing : null,
    readsIgnored,
  };
}

/** Whether the changed files are clean, and the tree by the rules that read more than one: `false` is no answer yet. */
async function isCleanApart(
  root: string,
  biome: string,
  changed: readonly string[],
  crossing: readonly string[],
): Promise<boolean> {
  const answers = await Promise.all([
    changed.length === 0
      ? null
      : runProjectBiome(root, biome, [
          ...CHECK,
          ...['--skip=project', '--skip=types'],
          ...['--files-ignore-unknown=true', '--no-errors-on-unmatched'],
          '--',
          ...changed,
        ]),
    crossing.length === 0
      ? null
      : runProjectBiome(root, biome, [
          ...['lint', '--error-on-warnings'],
          ...crossing.map((rule) => `--only=${rule}`),
        ]),
  ]);
  return answers.every((answer) => answer === null);
}

const minute = (at: string) => `${at.slice(0, 16).replace('T', ' ')}Z`;

export async function runBiome(
  context: CliContext,
  memory: CheckMemory | null = null,
): Promise<number> {
  const root = context.cwd;
  const biome = projectBiome(root);
  if (biome === null) {
    context.err(
      'Biome is not installed in this project (node_modules/.bin/biome): install @biomejs/biome, which the shared policy runs on',
    );
    return 1;
  }
  const question = memory === null ? null : await questionOf(memory, root, biome);
  if (memory === null || question === null) {
    const refused = await runProjectBiome(root, biome, CHECK);
    return refused === null ? 0 : relay(context, refused);
  }
  const before = await memory.answer('biome', question.whole, z.literal('clean'));
  if (before !== null) {
    context.out(`   nothing changed since ${minute(before.at)}, when it was clean`);
    return 0;
  }
  const isClean = await memory.cleanFiles('biome', question.way);
  const changed = [...question.files].filter(
    ([file, content]) => !isClean(file, content),
  );
  const isApart =
    question.crossing !== null &&
    changed.length <= Math.min(MOST_PATHS, question.files.size * MOST_CHANGED_PART);
  let judged = [...question.files];
  if (
    isApart &&
    (await isCleanApart(
      root,
      biome,
      changed.map(([file]) => file),
      question.crossing ?? [],
    ))
  ) {
    judged = changed;
    context.out(
      `   ${changed.length} changed file(s) read; ${question.files.size - changed.length} were clean before`,
    );
  } else {
    const refused = await runProjectBiome(root, biome, CHECK);
    if (refused !== null) return relay(context, refused);
  }
  if (await memory.isUnchanged(question.readsIgnored ? 'ignored' : undefined)) {
    await memory.keepCleanFiles('biome', question.way, judged);
    await memory.keepAnswer('biome', question.whole, 'clean');
  }
  return 0;
}

/** Biome speaks its own diagnostics. */
function relay(context: CliContext, refused: { code: number; said: string }): number {
  for (const line of refused.said.split('\n')) context.err(line);
  return refused.code;
}
