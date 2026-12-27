import { commandText, runFiniteCommand } from '../../../src/command.ts';

/** Runs a system program of macOS and answers with what it printed; a test puts its own in place. */
export type DarwinPortCommand = (
  argv: readonly [string, ...string[]],
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

const systemCommand: DarwinPortCommand = async (argv) => {
  const outcome = await runFiniteCommand({
    argv: [...argv],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 8 * 1024 * 1024 } },
    timeoutMs: 15_000,
  });
  const text = (channel: 'stdout' | 'stderr') =>
    commandText(outcome, channel, { trim: false, invalid: 'replace' });
  return {
    exitCode: outcome.exitCode,
    stdout: text('stdout'),
    stderr: text('stderr'),
  };
};

/**
 * Whether a process of the group listens on the port. The group is ours, so `lsof` sees its sockets
 * without root. It ends with 1 both when nothing matched and when it failed; only the second says why.
 */
export async function darwinGroupListensOn(
  input: { port: number; processGroupId: number },
  command: DarwinPortCommand = systemCommand,
): Promise<boolean> {
  const { exitCode, stdout, stderr } = await command([
    '/usr/sbin/lsof',
    '-nP',
    '-w',
    '-a',
    '-g',
    String(input.processGroupId),
    `-iTCP:${input.port}`,
    '-sTCP:LISTEN',
    '-t',
  ]);
  if (stdout.trim() !== '') return true;
  if (exitCode === 1 && stderr.trim() === '') return false;
  throw new Error(
    `lsof did not answer (exit ${String(exitCode)}): ${stderr.trim() || 'no reason given'}`,
  );
}
