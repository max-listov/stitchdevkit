import {
  type HeldNodeRun,
  type NodeRunPlace,
  type NodeRunWait,
  type RunScope,
  type RunScopeStop,
  runNodeRunCommand,
  withNodeRunPlace,
} from 'stitchdevkit/release';
import { NodeRunInterruptedError } from '../packages/sdk/release/src/node/run-place.ts';
import {
  type CommandEnvironment,
  signalExitStatus,
} from '../packages/sdk/src/command.ts';
import { TerminalCommandSignal } from '../packages/sdk/src/terminal-command.ts';
import { GATE_RUNTIME_MAX_SECONDS } from './gate-scope.ts';
import {
  nameScopeOutOfMemory,
  type ScopeMemoryReader,
  scopeMemoryAfterFailure,
} from './gate-scope-memory.ts';

/**
 * One gate run is one admission, one headroom check and one scope.
 *
 * `bun run gates` is a dozen stages, and the three that cost the most (the suite, the
 * conformance proof and the runtime-generation lane) each need the node's place, memory and a
 * scope that is stopped on exit. The run takes the place once, opens the scope once and runs the
 * whole command in it; a stage the run starts finds that it is already inside a run it was
 * admitted to and takes nothing. Every entry point of a gate stage goes through
 * `enterGateRun`, so `bun run gates` and `bun run test` are the same mechanism at two sizes.
 *
 * The place itself is the package's (`withNodeRunPlace`): the same one a project's own heavy run
 * takes through `devkit run`, so a gate and a project's suite are counted together.
 */

/** The variable by which a gate run started as its own process asks to stand in line: seconds. */
export const GATE_WAIT_ENVIRONMENT = 'DEVKIT_GATE_WAIT_SECONDS';

/**
 * The wait a gate run was started with: none named is the package's default line
 * (`DEFAULT_NODE_RUN_WAIT_SECONDS`), and `0` refuses a taken place at once.
 */
export function gateRunWait(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): NodeRunWait | undefined {
  const raw = environment[GATE_WAIT_ENVIRONMENT];
  if (raw === undefined || raw === '') return undefined;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 0)
    throw new Error(
      `gate-wait-invalid: ${GATE_WAIT_ENVIRONMENT} is a whole number of seconds, received ${JSON.stringify(raw)}`,
    );
  return { seconds };
}

interface GateRunEntry {
  /** What the admission registry names the run. */
  label: string;
  /** The script that is re-run inside the scope; the entry point's own `import.meta.path`. */
  script: string;
  args?: readonly string[];
  /**
   * The work, given the run it is inside, or `null` on a node that bounds nothing; there the
   * environment carries the named run its stages register under.
   */
  run: (held: HeldNodeRun | null, environment?: CommandEnvironment) => Promise<number>;
  /** What the run gives back before a full disk refuses it (`withNodeRunPlace`'s `reclaim`). */
  reclaim?: () => Promise<string | null>;
  /** What a test replaces; the defaults are the real node, the real terminal and the real stop. */
  deps?: {
    held?: () => HeldNodeRun | null;
    acquire?: (label: string) => Promise<NodeRunPlace>;
    execute?: (
      argv: readonly [string, ...string[]],
      environment: CommandEnvironment,
      signal: AbortSignal,
    ) => Promise<number>;
    stop?: (scope: RunScope) => Promise<RunScopeStop>;
    namedRunDirectory?: string;
    scopeMemory?: ScopeMemoryReader;
    /** Where the line about the scope's memory goes; standard error by default. */
    report?: (line: string) => void;
  };
}

/**
 * Run `entry.run` as one admitted run, and answer its exit code.
 *
 * Inside a run already (a stage started by `bun run gates`, or the whole command started by
 * the release transaction in the scope it opened) the work runs at once and takes nothing.
 * Otherwise the place is taken, the script is started again behind the scope's command
 * prefix with the run named in its environment, and the place is given back on every outcome.
 * A node that declares no envelope runs the work as it always did.
 *
 * It returns the code instead of exiting, because an exit inside the `try` never reaches the
 * `finally` that gives the place back.
 */
export async function enterGateRun(entry: GateRunEntry): Promise<number> {
  const acquire = entry.deps?.acquire;
  const wait = gateRunWait();
  let outcome: Awaited<ReturnType<typeof withNodeRunPlace<number>>>;
  try {
    outcome = await withNodeRunPlace({
      label: entry.label,
      kind: 'gate',
      runtimeMaxSeconds: GATE_RUNTIME_MAX_SECONDS,
      ...(wait ? { wait } : {}),
      ...(entry.reclaim ? { reclaim: entry.reclaim } : {}),
      deps: {
        ...(entry.deps?.held ? { held: entry.deps.held } : {}),
        ...(acquire ? { take: ({ label }) => acquire(label) } : {}),
        ...(entry.deps?.stop ? { stop: entry.deps.stop } : {}),
        ...(entry.deps?.namedRunDirectory
          ? { namedRunDirectory: entry.deps.namedRunDirectory }
          : {}),
      },
      inside: (held) => entry.run(held),
      /* Without an envelope the gate is still one named run; its stages name it as their parent. */
      unmanaged: ({ environment }) => entry.run(null, environment),
      granted: (run) => {
        const [head, ...rest] = [
          ...run.wrapper,
          process.execPath,
          entry.script,
          ...(entry.args ?? []),
        ];
        if (head === undefined) throw new Error('gate-run-empty-command');
        const memory = {
          scope: run.scope,
          memoryMb: run.memoryMb,
          ...(entry.deps?.scopeMemory === undefined
            ? {}
            : { read: entry.deps.scopeMemory }),
        };
        return nameScopeOutOfMemory({
          ...memory,
          action: async () => {
            const since = new Date();
            const code = await (entry.deps?.execute ?? runNodeRunCommand)(
              [head, ...rest],
              run.environment,
              run.signal,
            );
            /* The run printed its own failures; whether the scope ran out of memory is said after them, last. */
            if (code !== 0 && run.scope !== null) {
              const named = await scopeMemoryAfterFailure({
                ...memory,
                scope: run.scope,
                since,
              });
              if (named !== null) (entry.deps?.report ?? console.error)(named.line);
            }
            return code;
          },
        });
      },
    });
  } catch (error) {
    if (error instanceof TerminalCommandSignal) return signalExitStatus(error.signal);
    if (error instanceof NodeRunInterruptedError) return 130;
    throw error;
  }
  if (outcome.status === 'refused') {
    console.error(outcome.message);
    return 1;
  }
  return outcome.value;
}
