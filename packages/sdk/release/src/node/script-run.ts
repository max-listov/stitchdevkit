import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import { heldNodeRun } from './held-run.ts';
import { runInNodePlace } from './run-place-command.ts';

/**
 * The node had no place or no memory for the run, and the command was never started. The code is
 * the conventional "try again later", so a script tells a refused run from a failed one.
 */
export const RUN_REFUSED_EXIT = 75;
/** Long enough for any suite, short enough that a forgotten scope does not outlive the day. */
export const RUN_RUNTIME_MAX_SECONDS = 7_200;

/**
 * A heavy package script that takes the node's run place itself.
 *
 * Four products carried the same file for this (`scripts/node-run.ts`, `scripts/lib/node-run.ts`):
 * read an optional `--wait <seconds>` from the script's own arguments, and unless the process
 * already holds a place, run the script again inside one and return its exit code, or 75 when the
 * node refuses. The copies had drifted already (one passed `--no-env-file` to the interpreter,
 * one did not). The script calls this first:
 *
 *     const run = await admitScriptRun({ label: 'project-gate', kind: 'gate', script: import.meta.path });
 *     if (run.status === 'ran') process.exit(run.exitCode);
 *     const args = run.args; // the gate itself, now inside its place
 *
 * `inside` means the process is already in a place and goes on with its work there. Its `args` are
 * the script's arguments without `--wait <seconds>` in either case: a script started by hand inside
 * a place (`devkit-run … -- bun run screens --wait 60`) keeps the flag in its own argument list,
 * and a script that reads that list strictly would refuse a flag it never declared.
 */
export async function admitScriptRun(
  input: {
    label: string;
    kind: RunProgressKind;
    /** The task the run is for, as the caller names it; written beside the place for observers. */
    task?: string;
    /** The script to run again: usually `import.meta.path`. */
    script: string;
    /** The script's arguments; `--wait <seconds>` among them is read and not passed on. Defaults to this process's. */
    args?: readonly string[];
    /** Arguments for the interpreter before the script, such as `--no-env-file`. */
    interpreterArgs?: readonly string[];
    report?: (line: string) => void;
  },
  deps: { held?: typeof heldNodeRun; run?: typeof runInNodePlace } = {},
): Promise<{ status: 'ran'; exitCode: number } | { status: 'inside'; args: string[] }> {
  const { waitSeconds, rest } = takeWait(input.args ?? Bun.argv.slice(2));
  if ((deps.held ?? heldNodeRun)() !== null) return { status: 'inside', args: rest };
  const report = input.report ?? ((line: string) => console.error(line));
  const outcome = await (deps.run ?? runInNodePlace)({
    label: input.label,
    kind: input.kind,
    ...(input.task === undefined ? {} : { task: input.task }),
    argv: [process.execPath, ...(input.interpreterArgs ?? []), input.script, ...rest],
    runtimeMaxSeconds: RUN_RUNTIME_MAX_SECONDS,
    ...(waitSeconds === undefined ? {} : { wait: { seconds: waitSeconds } }),
    report,
  });
  if (outcome.status === 'refused') {
    report(outcome.message);
    return { status: 'ran', exitCode: RUN_REFUSED_EXIT };
  }
  return { status: 'ran', exitCode: outcome.exitCode };
}

/** `--wait <seconds>` taken out of a script's arguments; a value that is not whole seconds is refused. */
function takeWait(args: readonly string[]): { waitSeconds?: number; rest: string[] } {
  const rest: string[] = [];
  let waitSeconds: number | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg !== '--wait') {
      if (arg !== undefined) rest.push(arg);
      continue;
    }
    const raw = args[index + 1];
    if (!raw || !/^[1-9]\d{0,5}$/u.test(raw))
      throw new Error(
        'script-run-wait-invalid: --wait expects a positive whole number of seconds',
      );
    waitSeconds = Number(raw);
    index++;
  }
  return { ...(waitSeconds === undefined ? {} : { waitSeconds }), rest };
}
