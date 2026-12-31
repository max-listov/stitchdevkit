import { realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { commandText, runFiniteCommand } from '../../packages/sdk/src/command.ts';
import { CommandStartError } from '../../packages/sdk/src/command-error.ts';
import { thisAccountName } from '../../packages/sdk/src/this-account.ts';
import { OUTPUT_LIMIT } from './output-limit.ts';

/** What a terminal of the account answers for `devkit`: a path, nothing, or a shell that did not answer. */
type CommandByName =
  | { readonly status: 'found'; readonly command: string }
  | { readonly status: 'absent' }
  | { readonly status: 'not-read'; readonly reason: string };

const LOGIN_SHELL_TIMEOUT_MS = 15_000;

/** Where every system looks; what the account adds comes from its own profile. */
const SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin';

/**
 * Ask the login shell of an account which `devkit` it starts.
 *
 * The environment of the delivery is not passed on: a `node_modules/.bin` that `bun run` put first
 * would answer in place of the profile of the account.
 */
export async function readCommandByName(
  account: { shell: string | null; homedir: string; username: string } = {
    ...userInfo(),
    username: thisAccountName(),
  },
): Promise<CommandByName> {
  const shell =
    account.shell !== null && path.isAbsolute(account.shell) ? account.shell : '/bin/sh';
  let asked: Awaited<ReturnType<typeof runFiniteCommand>>;
  try {
    asked = await runFiniteCommand({
      argv: [shell, '-lc', 'command -v devkit'],
      cwd: '/',
      environment: {
        declared: {
          HOME: account.homedir,
          USER: account.username,
          LOGNAME: account.username,
          SHELL: shell,
          TERM: 'dumb',
          PATH: SYSTEM_PATH,
        },
      },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_LIMIT } },
      timeoutMs: LOGIN_SHELL_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof CommandStartError)
      return { status: 'not-read', reason: error.message };
    throw error;
  }
  if (asked.exitCode === null)
    return {
      status: 'not-read',
      reason: `${shell} -lc was ended by ${String(asked.signal)}`,
    };
  /* A profile may print lines of its own before the answer. */
  const command = commandText(asked, 'stdout', { trim: true }).split('\n').at(-1) ?? '';
  if (asked.exitCode === 0 && command !== '') return { status: 'found', command };
  return asked.exitCode === 0 || asked.exitCode === 1 || asked.exitCode === 127
    ? { status: 'absent' }
    : { status: 'not-read', reason: `${shell} -lc exited ${asked.exitCode}` };
}

/**
 * A delivery is over when the command people type is the one it installed. Another program under the
 * same name, found earlier on PATH, would go on answering with its own version.
 *
 * Only a command that was found and is another one refuses: an account without `/usr/local/bin` on
 * PATH, or with a shell that cannot be asked, is said in the answer. A root other than the machine's own
 * is on nobody's PATH, so there only a caller that brings its own `read` is answered.
 */
export async function assertCommandByName(input: {
  readonly targetRoot: string;
  readonly installed: string | undefined;
  readonly read?: () => Promise<CommandByName>;
}): Promise<string | undefined> {
  if (input.installed === undefined) return undefined;
  if (input.targetRoot !== '/' && input.read === undefined) return undefined;
  const answer = await (input.read ?? readCommandByName)();
  if (answer.status === 'absent') return 'absent from PATH of a login shell';
  if (answer.status === 'not-read') return `not read: ${answer.reason}`;
  const same =
    path.isAbsolute(answer.command) &&
    (await realpath(answer.command)) === (await realpath(input.installed));
  if (same) return answer.command;
  throw new Error(
    `dev-delivery-command-shadowed: the node is installed, and a login shell still starts ${answer.command} for \`devkit\`, not ${input.installed}. DevKit did not make that command, or it is a separate installation of one person: remove it or put it later on PATH, then deliver again`,
  );
}
