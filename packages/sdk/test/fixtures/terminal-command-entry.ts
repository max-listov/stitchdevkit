import { runTerminalCommand } from '../../src/terminal-command.ts';

/** Runs argv (after `--`) as a terminal command and exits with its status; a refusal exits 70. */
const [executable, ...args] = Bun.argv.slice(2);
if (!executable) throw new Error('terminal-command-entry needs a command');
try {
  process.exitCode = await runTerminalCommand({
    argv: [executable, ...args],
    environment: 'ambient',
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 70;
}
