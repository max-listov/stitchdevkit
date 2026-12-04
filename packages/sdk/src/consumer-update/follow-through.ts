import { z } from 'zod';
import { ambientEnvironmentWithoutInspector, runFiniteCommand } from '../command.ts';
import { shellQuote } from '../shell-quote.ts';
import {
  FOLLOW_THROUGH_COMMAND_TIMEOUT_MS,
  FOLLOW_THROUGH_OUTPUT_RELAY_MAX_BYTES,
  FOLLOW_THROUGH_OUTPUT_TAIL_LINES,
  FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES,
} from './budgets.ts';

const FollowThroughStepSchema = z.strictObject({
  command: z.string().min(1),
  exitCode: z.number().int(),
  durationMs: z.number().nonnegative(),
  /** The end of a failed command's output, so the verdict carries its refusal and not only its exit code. */
  outputTail: z.string().min(1).max(FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES).optional(),
});
type FollowThroughStep = z.infer<typeof FollowThroughStepSchema>;

const FollowThroughSchema = z.strictObject({
  status: z.enum(['completed', 'failed']),
  /** The commands that ran, in order; a failure is the last one. */
  steps: z.array(FollowThroughStepSchema),
  /** What did not run because an earlier command failed. */
  skipped: z.array(z.string().min(1)),
});
export type FollowThrough = z.infer<typeof FollowThroughSchema>;

/**
 * The commands an applied update runs now. The last of `nextCommands` is the verification, and it
 * grades the consumer's pins too, so while one still names the replaced suite it would fail on
 * the pin and not on the update. What comes before it — the suite's policy materialised — does not
 * read the pins and is about the new suite only, so it runs at once.
 */
export function followThroughCommands(input: {
  nextCommands: readonly string[];
  staleReferences: number;
}): readonly string[] {
  return input.staleReferences === 0
    ? input.nextCommands
    : input.nextCommands.slice(0, -1);
}

type RunCommand = (input: {
  command: string;
  cwd: string;
}) => Promise<{ exitCode: number; outputTail: string }>;

/**
 * Run what an applied update invalidated, instead of printing it.
 *
 * The updater listed its consequences as `Next:` — materialise the suite's
 * policy, verify — and every adoption then
 * executed that line by hand: a list "executed without thinking" was executed
 * by whoever read it, a step at a time, and a wave of consumers paid for each
 * hand-off. The commands are still the consumer's own scripts, found the same
 * way; only who runs them changes. The first failure stops the rest, because
 * each one grades what the one before produced.
 */
export async function followThroughUpdate(input: {
  commands: readonly string[];
  cwd: string;
  run: RunCommand;
  progress: (line: string) => void;
  now?: () => number;
}): Promise<FollowThrough> {
  const now = input.now ?? (() => performance.now());
  const steps: FollowThroughStep[] = [];
  for (const [index, command] of input.commands.entries()) {
    input.progress(`→ ${command}`);
    const started = now();
    const { exitCode, outputTail } = await input.run({ command, cwd: input.cwd });
    steps.push({
      command,
      exitCode,
      durationMs: Math.round(now() - started),
      ...(exitCode !== 0 && outputTail !== '' ? { outputTail } : {}),
    });
    if (exitCode !== 0) {
      const skipped = input.commands.slice(index + 1);
      input.progress(
        `✗ ${command} exited ${exitCode}; the suite is applied, so fix this and run ${[command, ...skipped].join(' && ')}`,
      );
      return FollowThroughSchema.parse({ status: 'failed', steps, skipped });
    }
  }
  return FollowThroughSchema.parse({ status: 'completed', steps, skipped: [] });
}

/**
 * The last lines a command printed, without colour codes and blank lines, within the tail bound:
 * what a verdict quotes of a command that failed. Lines give way from the front.
 */
export function outputTail(text: string): string {
  const lines = Bun.stripANSI(text)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
    .slice(-FOLLOW_THROUGH_OUTPUT_TAIL_LINES);
  while (
    lines.length > 1 &&
    Buffer.byteLength(lines.join('\n')) > FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES
  )
    lines.shift();
  const tail = lines.join('\n');
  return Buffer.byteLength(tail) <= FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES
    ? tail
    : Buffer.from(tail).subarray(-FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES).toString();
}

/**
 * Relays a command's output to stderr as it arrives, up to `FOLLOW_THROUGH_OUTPUT_RELAY_MAX_BYTES`;
 * the rest is counted and dropped. Volume never fails a command: the update is already applied
 * when follow-through runs, and the controller refuses a worker whose output exceeds its own
 * bound. Output is decoded leniently, because bytes that are not UTF-8 would fail that
 * controller's strict read of the whole stream. Channels are buffered separately for the tail so
 * pipe drain order between stdout and stderr cannot interleave fragments or bury stderr under
 * trailing stdout.
 */
function boundedStderrRelay() {
  const decoders = {
    stdout: new TextDecoder('utf-8', { fatal: false }),
    stderr: new TextDecoder('utf-8', { fatal: false }),
  };
  let relayed = 0;
  let omitted = 0;
  const recent = { stdout: '', stderr: '' };
  return {
    async onOutput(bytes: Uint8Array, channel: 'stdout' | 'stderr') {
      const text = decoders[channel].decode(bytes, { stream: true });
      recent[channel] = `${recent[channel]}${text}`.slice(
        -4 * FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES,
      );
      const size = Buffer.byteLength(text);
      const room = Math.max(0, FOLLOW_THROUGH_OUTPUT_RELAY_MAX_BYTES - relayed);
      const shown = size <= room ? text : Buffer.from(text).subarray(0, room).toString();
      relayed += Buffer.byteLength(shown);
      omitted += size - Buffer.byteLength(shown);
      if (shown) await Bun.write(Bun.stderr, shown);
    },
    tail(): string {
      const stdout = `${recent.stdout}${decoders.stdout.decode()}`;
      const stderr = `${recent.stderr}${decoders.stderr.decode()}`;
      return outputTail([stdout, stderr].filter(Boolean).join('\n'));
    },
    omittedNotice(): string | null {
      return omitted > 0
        ? `follow-through output truncated: ${omitted} bytes beyond the first ${FOLLOW_THROUGH_OUTPUT_RELAY_MAX_BYTES} were not relayed`
        : null;
    },
  };
}

/**
 * A consumer command, through the shell because the commands are script
 * invocations written for one. A command that starts with `bun` runs under the
 * given Bun executable instead of whatever `bun` the ambient PATH finds, so the
 * runtime that applied the update is the runtime that follows through. Output
 * streams to stderr, which keeps stdout free for the machine-readable document.
 */
export function shellCommandRunner(options: { bunExecutable: string }): RunCommand {
  return async ({ command, cwd }) => {
    const invocation = command.startsWith('bun ')
      ? `${shellQuote(options.bunExecutable)}${command.slice(3)}`
      : command;
    const relay = boundedStderrRelay();
    const result = await runFiniteCommand({
      argv: ['/bin/sh', '-c', invocation],
      cwd,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { stream: relay.onOutput },
      timeoutMs: FOLLOW_THROUGH_COMMAND_TIMEOUT_MS,
    });
    const notice = relay.omittedNotice();
    if (notice) console.error(notice);
    if (result.exitCode === null)
      throw new Error(`Command terminated by signal: ${result.signal}`);
    return { exitCode: result.exitCode, outputTail: relay.tail() };
  };
}
