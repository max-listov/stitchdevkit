import { requireProcess } from './run-process.ts';

/**
 * Runs `git` in `cwd` and returns its trimmed stdout; a non-zero exit throws with the command
 * and what it printed. A test prepares and inspects its fixture repositories through this one
 * function, so every `git` it starts runs under the bounded runner (a deadline, capped output,
 * the group stopped with its leader) and none is a hand-spawned process.
 */
export function git(cwd: string, ...args: string[]): Promise<string> {
  return requireProcess(['git', ...args], cwd);
}

/** Commit what is staged in `cwd` under the fixture identity, so a test names only its message. */
export function commit(cwd: string, message: string): Promise<string> {
  return git(
    cwd,
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'user.name=fixture',
    'commit',
    '-m',
    message,
  );
}
