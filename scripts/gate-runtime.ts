import { realpath, stat } from 'node:fs/promises';
import { commandText, runFiniteCommand } from 'stitchdevkit';
import { ambientEnvironmentWithoutInspector } from '../packages/sdk/src/command.ts';

/** The Bun a gate run's stages start: the file behind `bun` on the run's PATH, and what it says it is. */
export interface GateRuntime {
  executable: string;
  version: string;
  device: number;
  inode: number;
  size: number;
  /** When the file's bytes or its place last changed, as the filesystem recorded it. */
  changedAtMs: number;
}

/** A runtime answers its own version at once; one that does not is not asked twice. */
const VERSION_TIMEOUT_MS = 10_000;

/**
 * Read the runtime the stages resolve. A stage is `bun run <script>`, so the file is the one
 * `bun` names on the PATH the run was started with, followed through its links.
 */
export async function readGateRuntime(
  command: string | null = Bun.which('bun'),
): Promise<GateRuntime> {
  if (command === null)
    throw new Error('gate-runtime-unresolved: no bun on the PATH of this run');
  const executable = await realpath(command);
  const file = await stat(executable);
  const answer = await runFiniteCommand({
    argv: [executable, '--version'],
    cwd: '/',
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4_096 } },
    timeoutMs: VERSION_TIMEOUT_MS,
  });
  if (answer.exitCode !== 0)
    throw new Error(
      `gate-runtime-unreadable: ${executable} --version exited ${answer.exitCode}`,
    );
  return {
    executable,
    version: commandText(answer, 'stdout', { trim: true, invalid: 'replace' }),
    device: file.dev,
    inode: file.ino,
    size: file.size,
    changedAtMs: file.ctimeMs,
  };
}

/**
 * The refusal of a run whose runtime was replaced while it ran, or `null` when the file the
 * stages started with is the file they ended with.
 *
 * A replaced runtime splits one run across two: an artifact built before the change is refused by
 * the node after it, a process started before it no longer matches its own executable, a proof
 * recorded on one version is read on the other. Each of those fails in its own words, none of
 * which names the cause, so the run says it once, whatever its stages reported.
 */
export function gateRuntimeRefusal(
  started: GateRuntime,
  ended: GateRuntime,
): string | null {
  const same =
    started.executable === ended.executable &&
    started.version === ended.version &&
    started.device === ended.device &&
    started.inode === ended.inode &&
    started.size === ended.size &&
    started.changedAtMs === ended.changedAtMs;
  if (same) return null;
  const now =
    started.version === ended.version
      ? `is another file of Bun ${ended.version} now`
      : `is Bun ${ended.version} now`;
  const where =
    started.executable === ended.executable
      ? started.executable
      : `${started.executable} (now ${ended.executable})`;
  return `gate-runtime-replaced: ${where} was Bun ${started.version} when this run started and ${now}; the file changed at ${new Date(ended.changedAtMs).toISOString()}. Stages before and after that moment ran on different runtimes, so neither a red nor a green stage above describes this tree. Run the gates again.`;
}
