import { createHash } from 'node:crypto';
import path from 'node:path';
import { RELEASE_MEMORY_PAUSES } from '../../packages/sdk/release/src/node/memory/stand-pause.ts';
import { NODE_RUN_ENVIRONMENT } from '../../packages/sdk/src/node-run-environment.ts';
import { type GateBudgetMode, readGateBudgetMode } from '../gate-budget-line.ts';
import { runInRecordedScope } from '../gate-scope.ts';
import { nameScopeOutOfMemory } from '../gate-scope-memory.ts';
import { withGateUmask } from '../gate-umask.ts';
import type { TransactionContext } from './context.ts';
import { gateOwnerWatchWrapper } from './gate-owner-watch.ts';
import { GATE_COMMAND_TIMEOUT_MS } from './host-command.ts';
import { readRootOwnedFile } from './io.ts';
import { captureCaller } from './lifetime.ts';
import {
  AFTER_GATES_SECONDS,
  RELEASE_BUDGET_SECONDS,
  type TimedGateCommand,
  type TimedGates,
} from './release-budget.ts';

/**
 * The commands a candidate must pass, in order. This list is the receipt's `gates`
 * and the numbering of the logs (`1.log`, `2.log`, ...), so the order here is the
 * order of the evidence.
 */
export interface GateCommand {
  argv: readonly string[];
  /** The command that runs every stage of the gate: the only one placed in the node's scope. */
  scoped: boolean;
  /** The controller opens the required privileged lane and demotes ordinary stages itself. */
  rootController?: boolean;
  /**
   * What the command takes at its peak, in megabytes. A command that says so starts with the
   * scoped command instead of after it, on a node that holds both; it shares no file with it.
   */
  besideGatesMemoryMb?: number;
}

/**
 * The smoke at its peak, with room to grow: its own scope measured 2.22 GiB (57 s alone). It
 * packs the suite and installs it into a consumer in its own scratch, and the gates prove a
 * snapshot elsewhere, so the two meet only in memory.
 */
const SMOKE_MEMORY_MB = 2_560;

/** What the smoke takes when it runs after the gates: 51.6 to 55.8 s measured, 57 s alone. */
const SMOKE_AFTER_GATES_SECONDS = 57;

/**
 * What a release is told when a command it would run beside the gates runs after them.
 *
 * The release is judged when its last gate command ends, so a command moved behind the gates
 * spends the release's time, not its own: four releases in a row passed every gate and were
 * refused ten minutes in, 30 to 60 s late, having said at the start only that the smoke would run
 * after the gates. The line says what is left for the gates under each budget, so a run that
 * cannot make it is stopped by whoever reads it and not by the clock.
 */
export function describeAfterGates(input: {
  name: string;
  refusal: string;
  elapsedSeconds: number;
  seconds: number;
}): string {
  const left = (mode: GateBudgetMode) =>
    Math.max(
      0,
      RELEASE_BUDGET_SECONDS[mode] -
        AFTER_GATES_SECONDS -
        input.elapsedSeconds -
        input.seconds,
    ).toFixed(0);
  return `→ ${input.name} runs after the gates: ${input.refusal}. Its ${input.seconds} s then count against the release: the gates have ${left('full')} s from now when the run is whole and ${left('selective')} s when it selects, and a release that passes them later ends as release-budget-exceeded with nothing published`;
}

export const GATE_COMMANDS: readonly GateCommand[] = [
  { argv: ['bun', 'install', '--frozen-lockfile'], scoped: false },
  { argv: ['bun', 'run', 'gates'], scoped: true, rootController: true },
  {
    argv: ['bun', 'run', 'release:smoke'],
    scoped: false,
    besideGatesMemoryMb: SMOKE_MEMORY_MB,
  },
];

/** What the commands that may start beside the gates take together, in megabytes. */
export function besideGatesMemoryMb(): number {
  return GATE_COMMANDS.reduce((sum, gate) => sum + (gate.besideGatesMemoryMb ?? 0), 0);
}

export function gateCommandTexts(): string[] {
  return GATE_COMMANDS.map((gate) => gate.argv.join(' '));
}

/** Where one gate command's log is kept. */
export function gateLogFile(logs: string, index: number): string {
  return path.join(logs, `${index + 1}.log`);
}

/**
 * Run the gate commands in the clean workspace. The full gate's root controller demotes ordinary
 * stages to the gate account and retains privilege only for its mandatory native lane. The full gate
 * runs inside the system scope the node asks for. Its first process watches this controller and,
 * when the controller is killed outright, stops the gates, returns the stands it paused and
 * stops the scope (`gate-owner-watch.ts`); the scope is also recorded, so whatever survives that
 * is reaped by the next run. The install and the smoke need none.
 *
 * The smoke starts with the gates when the node holds both at once, and after them when it
 * does not: the node is read once, before either starts, and the run says which it chose.
 * Both are awaited whatever the other does, so no command outlives the stage, and a failed
 * stage reports the gates first.
 *
 * Every stage of `bun run gates` runs in that one scope: the gate command recognises the
 * scope it was started in, takes the node's admission and the headroom check once for the
 * run (`scripts/gate-run-admission.ts`) and starts its stages inside, the same path
 * `bun run gates` takes by hand, so there is no stage this transaction runs outside it.
 *
 * It answers with what each command took and the budget the gates said judged them, which is
 * what the release is then held to (`release-budget.ts`).
 */
export async function runGates(
  tx: TransactionContext,
  workspace: string,
  logs: string,
): Promise<TimedGates> {
  return await withGateUmask(async () => {
    const gateScope = await tx.environment.gateScope();
    /* The scope's first process watches this controller, so a controller killed outright does not leave its gates running. */
    const scopeWrapper =
      gateScope.scope === null
        ? gateScope.wrapper
        : [
            ...gateScope.wrapper,
            ...gateOwnerWatchWrapper({
              owner: await captureCaller(process.pid),
              records: path.join(tx.profile.stateRoot, RELEASE_MEMORY_PAUSES),
              scope: gateScope.scope,
            }),
          ];
    const startedAt = performance.now();
    const commands: TimedGateCommand[] = [];
    let budgetMode: GateBudgetMode | null = null;
    const timed = async (index: number, gate: GateCommand, beside: boolean) => {
      const startedAt = performance.now();
      const output = await run(index, gate);
      commands.push({
        name: gate.argv.join(' '),
        seconds: (performance.now() - startedAt) / 1_000,
        beside,
      });
      if (gate.scoped) budgetMode = readGateBudgetMode(output);
    };
    const run = (index: number, gate: GateCommand) => {
      const gateEnvironment: Record<string, string> = {
        ...(gate.scoped && gateScope.held
          ? { [NODE_RUN_ENVIRONMENT]: JSON.stringify(gateScope.held) }
          : {}),
        ...(gate.scoped && gateScope.progressEnvironment
          ? gateScope.progressEnvironment
          : {}),
      };
      const command = (wrapper: readonly string[]) =>
        tx.environment.host({
          timeoutMs: GATE_COMMAND_TIMEOUT_MS,
          argv: [...gate.argv],
          cwd: workspace,
          user: gate.rootController ? 'root' : tx.profile.gateUser,
          logFile: gateLogFile(logs, index),
          ...(gate.scoped ? { wrapper } : {}),
          ...(Object.keys(gateEnvironment).length > 0
            ? { environment: gateEnvironment }
            : {}),
        });
      /*
       * The scope root opened around the gates ends with them, however they end; a failure in it
       * says first whether the scope ran out of memory, because then the tests it names were
       * stopped, not failed.
       */
      return gate.scoped
        ? runInRecordedScope({
            recordFile: path.join(tx.root, 'gate-scope.json'),
            scope: gateScope.scope,
            action: () =>
              nameScopeOutOfMemory({
                scope: gateScope.scope,
                memoryMb: gateScope.memoryMb,
                /* A cancelled release ends at once; what it did not read it says it did not read. */
                read: (scope, since) =>
                  tx.environment.signal?.aborted
                    ? Promise.resolve({
                        status: 'unread',
                        detail: 'the release was cancelled before the journal was read',
                      })
                    : tx.environment.scopeMemory(scope, since),
                action: () => command(scopeWrapper),
              }),
          })
        : command([]);
    };
    const started = new Set<number>();
    for (const [index, gate] of GATE_COMMANDS.entries()) {
      if (started.has(index)) continue;
      tx.environment.signal?.throwIfAborted();
      const beside: [number, GateCommand][] = [];
      if (gate.scoped)
        for (const [later, companion] of GATE_COMMANDS.entries()) {
          if (later <= index || companion.besideGatesMemoryMb === undefined) continue;
          const refusal = await tx.environment.roomBesideGates(
            companion.besideGatesMemoryMb,
          );
          const name = companion.argv.join(' ');
          if (refusal !== null) {
            console.error(
              describeAfterGates({
                name,
                refusal,
                elapsedSeconds: tx.environment.elapsedSeconds(),
                seconds: SMOKE_AFTER_GATES_SECONDS,
              }),
            );
            continue;
          }
          console.error(`→ ${name} runs beside the gates`);
          started.add(later);
          beside.push([later, companion]);
        }
      const outcomes = await Promise.allSettled([
        timed(index, gate, false),
        ...beside.map(([later, companion]) => timed(later, companion, true)),
      ]);
      for (const outcome of outcomes)
        if (outcome.status === 'rejected') throw outcome.reason;
    }
    return {
      budgetMode,
      commands,
      wallSeconds: (performance.now() - startedAt) / 1_000,
    };
  });
}

/** One entry per gate command: the command, the digest of its log and the log's size. */
export async function gateEvidence(logs: string, ownerUid: number) {
  return await Promise.all(
    gateCommandTexts().map(async (command, index) => {
      const bytes = await readRootOwnedFile(
        gateLogFile(logs, index),
        undefined,
        ownerUid,
      );
      return {
        command,
        logDigest: createHash('sha256').update(bytes).digest('hex'),
        bytes: Buffer.byteLength(bytes),
      };
    }),
  );
}
