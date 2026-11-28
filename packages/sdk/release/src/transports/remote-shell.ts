import { shellQuote } from '../../../src/shell-quote.ts';

/**
 * OpenSSH does not deliver a remote argv. Every element after the host is
 * concatenated with single spaces into one string, and the remote login shell
 * parses that string. Anything meaningful to a shell — spaces, quotes, `$`,
 * `;`, newlines — must therefore be quoted here, before it leaves this machine.
 */

/**
 * Compose the single remote command string that OpenSSH expects, from the argv
 * the caller means the remote shell to execute.
 */
export function buildRemoteShellCommand(argv: readonly string[]): string {
  if (argv.length === 0) {
    throw new Error('Remote shell command requires at least one argument');
  }
  return argv.map(shellQuote).join(' ');
}
