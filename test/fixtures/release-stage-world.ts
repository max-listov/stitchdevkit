import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseCommands, ReleaseContext } from '../../scripts/release/commands.ts';
import { git } from './git.ts';
import { runProcess } from './run-process.ts';

/**
 * What a stage of the DevKit release is tested against: commands answered from a table, the
 * stage's own commands run for real, and a repository with a release left uncommitted.
 */
export type StageAnswer = { exitCode?: number; stdout?: string; stderr?: string };

/** Commands a stage would run, answered from a table; what was asked is kept in order. */
export function answeredCommands(
  answers: (argv: readonly string[]) => StageAnswer | undefined,
): { commands: ReleaseCommands; asked: string[][] } {
  const asked: string[][] = [];
  const answer = (argv: readonly string[]) => {
    asked.push([...argv]);
    const found = answers(argv) ?? {};
    return {
      exitCode: found.exitCode ?? 0,
      stdout: found.stdout ?? '',
      stderr: found.stderr ?? '',
    };
  };
  return {
    asked,
    commands: {
      capture: async (argv) => answer(argv),
      terminal: async (argv) => answer(argv).exitCode,
    },
  };
}

/** The stage's own commands, run for real in `root`; `answers` takes a command first. */
export function realCommands(
  root: string,
  answers: (argv: readonly string[]) => StageAnswer | undefined = () => undefined,
): { commands: ReleaseCommands; asked: string[][] } {
  const asked: string[][] = [];
  const run = async (argv: readonly [string, ...string[]]) => {
    asked.push([...argv]);
    const answered = answers(argv);
    if (answered !== undefined)
      return {
        exitCode: answered.exitCode ?? 0,
        stdout: answered.stdout ?? '',
        stderr: answered.stderr ?? '',
      };
    return await runProcess(argv, root);
  };
  return {
    asked,
    commands: { capture: run, terminal: async (argv) => (await run(argv)).exitCode },
  };
}

export function stageContext(
  root: string,
  commands: ReleaseCommands,
  version = '1.0.1',
): ReleaseContext & { said: string[] } {
  const said: string[] = [];
  return {
    root,
    version,
    tag: `v${version}`,
    commands,
    said,
    say: (line) => said.push(line),
  };
}

/** Whether a command starts with these words. */
export const startsWith = (argv: readonly string[], ...head: string[]) =>
  head.every((word, index) => argv[index] === word);

/**
 * A repository tagged v1.0.0 and pushed to a bare origin beside it, with the release of 1.0.1
 * left uncommitted (one staged file, one unstaged, one untracked, one ignored) and its message
 * in a file outside the tree.
 */
export async function releaseRepository(base: string): Promise<{
  root: string;
  origin: string;
  messageFile: string;
}> {
  const root = path.join(base, 'checkout');
  const origin = path.join(base, 'origin.git');
  await mkdir(root, { recursive: true });
  await git(base, 'init', '--bare', '-b', 'main', origin);
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  await git(root, 'config', 'user.name', 'Release');
  await git(root, 'remote', 'add', 'origin', origin);
  await mkdir(path.join(root, 'packages/a'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"version":"1.0.0"}\n');
  await writeFile(path.join(root, 'packages/a/a.ts'), '1\n');
  await writeFile(path.join(root, '.gitignore'), 'scratch/\n');
  await git(root, 'add', '--all');
  await git(root, 'commit', '-m', 'chore(repo): start the suite at 1.0.0');
  await git(root, 'tag', '-a', 'v1.0.0', '-m', '1.0.0');
  await git(root, 'push', '--quiet', 'origin', 'main', 'v1.0.0');
  await writeFile(path.join(root, 'package.json'), '{"version":"1.0.1"}\n');
  await git(root, 'add', 'package.json');
  await writeFile(path.join(root, 'packages/a/a.ts'), '2\n');
  await writeFile(path.join(root, 'packages/a/new.ts'), 'new\n');
  await mkdir(path.join(root, 'scratch'));
  await writeFile(path.join(root, 'scratch/ignored.txt'), 'never released\n');
  const messageFile = path.join(base, 'release-message.txt');
  await writeFile(messageFile, 'chore(release): bump the suite to 1.0.1\n');
  return { root, origin, messageFile };
}
