import type { RuntimeGeneration } from '../runtime/generation-contract.ts';

/** What PM2 is told to start for a generation, and what it reports back about it. */
type Pm2Launch = {
  script: string;
  args: string[];
  interpreter: string;
  interpreterArgs: string[];
};

/**
 * How PM2 starts a generation. A generation launched as a command hands PM2 its interpreter as
 * the program and the entry as an argument: PM2 given a named interpreter loads the entry
 * through its own container with `require()`, which refuses a module that uses top-level
 * await, and the process crash-loops only after the previous one was stopped. A generation
 * without `launch` was started the other way, by an earlier DevKit or a historical supervisor,
 * and is recognised as it runs.
 */
export function pm2Launch(boot: RuntimeGeneration['boot']): Pm2Launch {
  if (boot.interpreter && boot.launch === 'command')
    return {
      script: boot.interpreter,
      args: [...(boot.interpreterArgs ?? []), boot.executable, ...boot.args],
      interpreter: 'none',
      interpreterArgs: [],
    };
  return {
    script: boot.executable,
    args: boot.args,
    interpreter: boot.interpreter ?? 'none',
    interpreterArgs: boot.interpreterArgs ?? [],
  };
}

/**
 * The entry an app PM2 reports runs: its program, or, for a generation launched as a command,
 * the argument after the interpreter's own arguments.
 */
export function pm2Entry(
  reported: { pm_exec_path: string; args?: string[] | undefined },
  boot: RuntimeGeneration['boot'] | undefined,
): string {
  if (!boot?.interpreter || boot.launch !== 'command') return reported.pm_exec_path;
  if (reported.pm_exec_path !== boot.interpreter) return reported.pm_exec_path;
  return reported.args?.[boot.interpreterArgs?.length ?? 0] ?? reported.pm_exec_path;
}
