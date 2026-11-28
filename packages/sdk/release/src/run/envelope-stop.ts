import { statSync } from 'node:fs';
import { z } from 'zod';
import {
  type CapturedCommand,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { parseProperties, scalarProperty } from '../foreign-text/systemctl.ts';

/** The manager that created a scope also owns its state and teardown. */
export type RunEnvelopeManager = 'user' | 'system';

/** Use only the current user's owned runtime directory when the caller omitted it. */
export function userManagerPrefix(
  manager: RunEnvelopeManager,
  input: {
    runtimeDirectory?: string | undefined;
    uid?: number | undefined;
    ownerOf?: (directory: string) => number | null;
  } = { runtimeDirectory: Bun.env.XDG_RUNTIME_DIR, uid: process.getuid?.() },
): string[] {
  if (manager !== 'user' || input.runtimeDirectory || input.uid === undefined) return [];
  const directory = `/run/user/${input.uid}`;
  return (input.ownerOf ?? directoryOwner)(directory) === input.uid
    ? ['env', `XDG_RUNTIME_DIR=${directory}`]
    : [];
}

function directoryOwner(directory: string): number | null {
  // tolerates: an unreadable directory is not proven to belong to this user.
  try {
    const metadata = statSync(directory);
    return metadata.isDirectory() ? metadata.uid : null;
  } catch {
    return null;
  }
}

export function runEnvelopeManagerArgument(manager: RunEnvelopeManager): string[] {
  return manager === 'user' ? ['--user'] : ['--system'];
}

/** One transport for bounded queries and commands to the owning manager. */
export function runEnvelopeManagerCommand(
  manager: RunEnvelopeManager,
  command: string,
  args: readonly string[],
): { command: string; args: string[] } {
  const [head, ...rest] = [
    ...userManagerPrefix(manager),
    command,
    ...runEnvelopeManagerArgument(manager),
    ...args,
  ];
  return { command: head ?? command, args: rest };
}

const RunScopeNameSchema = z
  .string()
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*-[0-9a-f]{12}\.scope$/);

export type RunScopeStop =
  | { status: 'stopped'; unit: string }
  /** The owning manager proves the scope has no remaining cgroup. */
  | { status: 'absent'; unit: string }
  | { status: 'unstoppable'; unit: string; detail: string };

const SCOPE_STATE_PROPERTIES = ['LoadState', 'ControlGroup', 'ActiveState', 'SubState'];

type ScopeCommandObservation =
  | { result: CapturedCommand; cause?: never }
  | { result: null; cause: unknown };

/** A failed command is evidence to retain, even when a later query proves the unit gone. */
async function observeScopeCommand(
  manager: RunEnvelopeManager,
  capture: StageCapture,
  args: string[],
  timeoutMs = STAGE_QUERY_TIMEOUT_MS,
): Promise<ScopeCommandObservation> {
  try {
    return {
      result: await capture({
        ...runEnvelopeManagerCommand(manager, 'systemctl', args),
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      }),
    };
  } catch (cause) {
    // tolerates: a query failure cannot prove the unit gone; its cause remains in the refusal.
    return { result: null, cause };
  }
}

function describeScopeCommand(
  name: string,
  observation: ScopeCommandObservation,
): string {
  if (observation.result === null)
    return `systemctl ${name} unavailable: ${observation.cause instanceof Error ? observation.cause.message : String(observation.cause)}`;
  const { exitCode, stdout, stderr } = observation.result;
  return `systemctl ${name} exit=${exitCode} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
}

function scopeStateProperties(stdout: string): Map<string, string[]> | null {
  const properties = parseProperties(stdout);
  if (
    properties.size !== SCOPE_STATE_PROPERTIES.length ||
    stdout.split('\n').filter(Boolean).length !== SCOPE_STATE_PROPERTIES.length ||
    SCOPE_STATE_PROPERTIES.some((name) => scalarProperty(properties, name) === undefined)
  )
    return null;
  return properties;
}

/**
 * A unit that ended is `inactive/dead`, or `failed/failed` when systemd stopped it for a result
 * such as `oom-kill`: the kernel killed one process, systemd killed the rest, and the unit keeps
 * the failure until it is collected. Either is terminal once the cgroup is gone; a `failed` scope
 * still holding a cgroup is not.
 */
function scopeIsTerminal(exitCode: number, stdout: string): boolean {
  const properties = scopeStateProperties(stdout);
  if (properties === null) return false;
  const field = (name: string) => scalarProperty(properties, name);
  const identified =
    (field('LoadState') === 'loaded' && exitCode === 0) ||
    (field('LoadState') === 'not-found' && (exitCode === 0 || exitCode === 4));
  const ended =
    (field('ActiveState') === 'inactive' && field('SubState') === 'dead') ||
    (field('ActiveState') === 'failed' && field('SubState') === 'failed');
  return identified && field('ControlGroup') === '' && ended;
}

function scopeIsReaping(result: CapturedCommand, unit: string): boolean {
  const properties = scopeStateProperties(result.stdout);
  if (properties === null || result.exitCode !== 0) return false;
  const field = (name: string) => scalarProperty(properties, name);
  const group = field('ControlGroup');
  if (group === undefined) return false;
  const parts = group.split('/');
  const shuttingDown =
    field('ActiveState') === 'deactivating' &&
    ['stop-sigterm', 'stop-sigkill'].includes(field('SubState') ?? '');
  const collecting = field('ActiveState') === 'inactive' && field('SubState') === 'dead';
  return (
    field('LoadState') === 'loaded' &&
    (shuttingDown || collecting) &&
    group.startsWith('/') &&
    parts.at(-1) === unit &&
    parts.slice(1).every((part) => part && part !== '.' && part !== '..') &&
    !/[\\\r\n\0]/.test(group)
  );
}

/** A manager can still collect a dead unit's cgroup; only exact-unit shutdown states are retried. */
export async function reconcileRunScopeState(input: {
  unit: string;
  manager: RunEnvelopeManager;
  capture: StageCapture;
  clock?: { now: () => number; sleep: (milliseconds: number) => Promise<void> };
}): Promise<{
  last: ScopeCommandObservation;
  queries: number;
  deadlineExpired: boolean;
}> {
  const clock = input.clock ?? {
    now: () => performance.now(),
    sleep: (milliseconds: number) => Bun.sleep(milliseconds),
  };
  const deadline = clock.now() + STAGE_QUERY_TIMEOUT_MS;
  const remaining = () => Math.max(0, Math.floor(deadline - clock.now()));
  let queries = 0;
  let last: ScopeCommandObservation = {
    result: null,
    cause: new Error('scope reaping query deadline expired'),
  };
  for (;;) {
    const timeoutMs = remaining();
    if (timeoutMs === 0) break;
    last = await observeScopeCommand(
      input.manager,
      input.capture,
      ['show', input.unit, `--property=${SCOPE_STATE_PROPERTIES.join(',')}`],
      timeoutMs,
    );
    queries++;
    if (last.result === null || !scopeIsReaping(last.result, input.unit))
      return { last, queries, deadlineExpired: false };
    // Pace manager reads without extending the one query budget.
    const pause = Math.min(250, remaining());
    if (pause > 0) await clock.sleep(pause);
  }
  return { last, queries, deadlineExpired: true };
}

/** Read-only liveness check for a recorded run scope; fails closed as `unreadable`. */
export async function observeRunEnvelopeScope(input: {
  unit: string;
  manager?: RunEnvelopeManager;
  capture?: StageCapture;
}): Promise<'gone' | 'live' | 'unreadable'> {
  if (!RunScopeNameSchema.safeParse(input.unit).success) return 'unreadable';
  const manager = input.manager ?? 'user';
  const capture = input.capture ?? runStageCommand;
  const observation = await observeScopeCommand(manager, capture, [
    'show',
    input.unit,
    `--property=${SCOPE_STATE_PROPERTIES.join(',')}`,
  ]);
  if (observation.result === null) return 'unreadable';
  if (scopeIsTerminal(observation.result.exitCode, observation.result.stdout))
    return 'gone';
  if (observation.result.exitCode !== 0) return 'unreadable';
  const properties = scopeStateProperties(observation.result.stdout);
  if (properties === null) return 'unreadable';
  return scalarProperty(properties, 'LoadState') === 'loaded' ? 'live' : 'unreadable';
}

/** Kill a named owned scope; teardown always requires terminal manager state and an empty cgroup. */
export async function stopRunEnvelopeScope(input: {
  unit: string;
  manager?: RunEnvelopeManager;
  capture?: StageCapture;
}): Promise<RunScopeStop> {
  if (!RunScopeNameSchema.safeParse(input.unit).success)
    return {
      status: 'unstoppable',
      unit: input.unit,
      detail: 'run scope name is invalid',
    };
  const manager = input.manager ?? 'user';
  const capture = input.capture ?? runStageCommand;
  const command = (args: string[]) => observeScopeCommand(manager, capture, args);
  const killed = await command([
    'kill',
    '--kill-whom=all',
    '--signal=SIGKILL',
    input.unit,
  ]);
  // A stop exit alone does not establish that the cgroup is gone.
  const stopped = await command(['stop', input.unit]);
  const reconciled = await reconcileRunScopeState({ unit: input.unit, manager, capture });
  const state = reconciled.last;
  if (state.result && scopeIsTerminal(state.result.exitCode, state.result.stdout))
    return {
      status: killed.result?.exitCode === 0 ? 'stopped' : 'absent',
      unit: input.unit,
    };
  return {
    status: 'unstoppable',
    unit: input.unit,
    detail: [
      describeScopeCommand('kill', killed),
      describeScopeCommand('stop', stopped),
      `show queries=${reconciled.queries}${reconciled.deadlineExpired ? ' reaping deadline expired' : ''}`,
      describeScopeCommand('show', state),
    ].join('; '),
  };
}

export function describeRunScopeStop(stop: RunScopeStop): string {
  if (stop.status === 'stopped') return `the run's unit was stopped: ${stop.unit}`;
  if (stop.status === 'absent') return `the run's unit was already gone: ${stop.unit}`;
  return `run-scope-unstoppable: ${stop.detail} (${stop.unit})`;
}
