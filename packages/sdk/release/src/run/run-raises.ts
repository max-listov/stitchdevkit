import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { type Actor, ActorSchema, actorAddress } from '../../../src/actor.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { OutOfTurnWord } from '../../../src/run-times.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { RunWorkloadError } from './workload/errors.ts';

/**
 * A project or one waiting run put first in the node's line by somebody's word, until a time.
 *
 * The setting `priorities` is the standing order of the projects and is read once, when a run begins to
 * wait: it moves nobody who already waits, and a run that waited half an hour stands before every
 * priority it can name. A raise is the other thing an owner asks for: this first, now, and back to
 * the ordinary order by itself.
 *
 * It lives in a file of its own (`run-raises.json`, beside `run-queue.json`), because the queue is
 * read strictly by every DevKit installed on the node. What those older versions have to obey is the
 * order, and that is the `priority` of each entry, so a raise writes a priority no file can name into
 * the entries it covers and keeps the one they had in `lifted`.
 */
export const RAISED_PROJECT_PRIORITY = 200;
/** One run raised by name stands before the runs of a raised project. */
export const RAISED_RUN_PRIORITY = 300;
/** The longest a raise lasts: one that needs more is an order of projects, and has its own file. */
export const RUN_RAISE_MAX_SECONDS = 86_400;

const RunRaiseTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('project'), project: z.string().min(1) }),
  z.object({ kind: z.literal('run'), waitId: z.uuid(), label: z.string().min(1) }),
]);
export type RunRaiseTarget = z.infer<typeof RunRaiseTargetSchema>;

export const RunRaiseSchema = z.object({
  id: z.uuid(),
  target: RunRaiseTargetSchema,
  /** Why it goes first, in the words of whoever raised it. */
  reason: z.string().min(1).max(512).regex(/\S/),
  /** The message or recording that asked for it; `null` when a person raised it by hand. */
  source: z.string().min(1).max(512).regex(/\S/).nullable(),
  /** Who ran the command; `null` when nothing identified them. */
  actor: ActorSchema.nullable(),
  raisedAt: UtcInstantSchema,
  /** When everything it raised stands in the ordinary order again. */
  until: UtcInstantSchema,
});
export type RunRaise = z.infer<typeof RunRaiseSchema>;

const LiftedRunSchema = z.object({
  /** The waiter whose priority was replaced, or the admission a raised waiter was given. */
  id: z.uuid(),
  raiseId: z.uuid(),
  /** The priority it goes back to. */
  priority: z.number().int().min(0),
});

const RunRaisesSchema = z.object({
  schema: z.literal('run-raises/v1'),
  raises: z.array(RunRaiseSchema),
  lifted: z.array(LiftedRunSchema),
});
export type RunRaises = z.infer<typeof RunRaisesSchema>;

export function runRaisesFile(stateRoot: string): string {
  return path.join(stateRoot, 'run-raises.json');
}

const NO_RAISES: RunRaises = { schema: 'run-raises/v1', raises: [], lifted: [] };

/** The node's raises. A file that does not parse is refused by name, never read as «nobody is raised». */
export async function readRunRaises(stateRoot: string): Promise<RunRaises> {
  const file = runRaisesFile(stateRoot);
  const raw = await readFile(file, 'utf8').catch((cause: unknown) => {
    if (isMissing(cause)) return null;
    throw new RunWorkloadError('run-raises-unreadable', 'raises IO failed', { cause });
  });
  if (raw === null) return NO_RAISES;
  const parsed = RunRaisesSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success)
    throw new RunWorkloadError('run-raises-unreadable', `${file} is not run-raises/v1`, {
      cause: parsed.error,
    });
  return parsed.data;
}

/** Written under the admission lock, in the directory the queue already stands in. */
export async function writeRunRaises(
  stateRoot: string,
  raises: RunRaises,
): Promise<void> {
  await writeFileAtomic(
    runRaisesFile(stateRoot),
    `${JSON.stringify(RunRaisesSchema.parse(raises), null, 2)}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

const lasts = (raise: RunRaise, now: Date) => Date.parse(raise.until) > now.getTime();

/** The raises that hold now. */
export function activeRunRaises(raises: RunRaises, now: Date): RunRaise[] {
  return raises.raises.filter((raise) => lasts(raise, now));
}

/** The raise that puts a waiting run first now: its own before the one of its project. */
export function raiseCovering(
  active: readonly RunRaise[],
  waiter: { waitId: string; project: string | null },
): RunRaise | null {
  return (
    active.find(
      ({ target }) => target.kind === 'run' && target.waitId === waiter.waitId,
    ) ??
    active.find(
      ({ target }) => target.kind === 'project' && target.project === waiter.project,
    ) ??
    null
  );
}

/** The raise a waiter or a holder is marked with, or `null`. */
export function raiseOf(raises: RunRaises, id: string): RunRaise | null {
  const lifted = raises.lifted.find((entry) => entry.id === id);
  if (lifted === undefined) return null;
  return raises.raises.find((raise) => raise.id === lifted.raiseId) ?? null;
}

/**
 * The line and the raises brought together at one moment: a waiter that a raise covers takes its
 * priority, one that no raise covers any more goes back to the priority it had, and what nobody
 * stands under is dropped. `holders` are the admissions alive now; a caller that did not read them
 * leaves it out, and the marks of holders stay as they are.
 */
export function settleRunRaises<
  Waiter extends { waitId: string; project: string | null; priority: number },
>(input: {
  waiters: readonly Waiter[];
  raises: RunRaises;
  now: Date;
  holders?: ReadonlySet<string>;
}): { waiters: Waiter[]; raises: RunRaises; changed: boolean } {
  const active = activeRunRaises(input.raises, input.now);
  const known = new Map(input.raises.lifted.map((entry) => [entry.id, entry]));
  const standing = new Set(input.waiters.map((waiter) => waiter.waitId));
  const lifted: RunRaises['lifted'] = input.raises.lifted.filter(
    ({ id }) => !standing.has(id) && (input.holders?.has(id) ?? true),
  );
  const waiters = input.waiters.map((waiter): Waiter => {
    const before = known.get(waiter.waitId);
    const raise = raiseCovering(active, waiter);
    if (raise === null)
      return before === undefined ? waiter : { ...waiter, priority: before.priority };
    lifted.push({
      id: waiter.waitId,
      raiseId: raise.id,
      priority: before?.priority ?? waiter.priority,
    });
    const priority =
      raise.target.kind === 'run' ? RAISED_RUN_PRIORITY : RAISED_PROJECT_PRIORITY;
    return waiter.priority === priority ? waiter : { ...waiter, priority };
  });
  const used = new Set(lifted.map((entry) => entry.raiseId));
  const kept = input.raises.raises.filter(
    (raise) =>
      used.has(raise.id) || (raise.target.kind === 'project' && lasts(raise, input.now)),
  );
  const raises: RunRaises = { ...input.raises, raises: kept, lifted };
  return {
    waiters,
    raises,
    changed:
      waiters.some((waiter, index) => waiter !== input.waiters[index]) ||
      !Bun.deepEquals(raises, input.raises),
  };
}

/** The same raises with a place given to a raised waiter marked as given by its raise. */
export function carryRaiseToHolder(
  raises: RunRaises,
  waitId: string | undefined,
  admissionId: string,
): RunRaises | null {
  const lifted = raises.lifted.find((entry) => entry.id === waitId);
  /* The waiter keeps its own mark: a place given back for want of memory is asked for again. */
  return lifted === undefined
    ? null
    : { ...raises, lifted: [...raises.lifted, { ...lifted, id: admissionId }] };
}

/**
 * Whether a run waits longer because others were raised before it: one of them holds a place or
 * stands in line, and this run is not raised itself.
 */
export function standsBehindRaised(
  raises: RunRaises,
  waitId: string | undefined,
): boolean {
  return raises.lifted.length > 0 && !raises.lifted.some((entry) => entry.id === waitId);
}

/** Why one run goes first; without a source nobody's message asked for it, and a rule of the node did. */
export type RaiseWord = Pick<RunRaise, 'source'> & Pick<OutOfTurnWord, 'words'>;

/** The raises with one waiter raised, for as long as it waits, by the word it asks to go first with. */
export function raisedByWord(
  raises: RunRaises,
  waiter: { waitId: string; label: string; waitingSince: string; waitSeconds: number },
  word: RaiseWord,
  actor: Actor | null,
): RunRaises {
  const until = Date.parse(waiter.waitingSince) + waiter.waitSeconds * 1_000;
  const raise: RunRaise = {
    id: randomUUID(),
    target: { kind: 'run', waitId: waiter.waitId, label: waiter.label },
    reason: word.words,
    source: word.source,
    actor,
    raisedAt: waiter.waitingSince,
    until: new Date(until).toISOString(),
  };
  return { ...raises, raises: [...raises.raises, raise] };
}

/** Who raised it, on whose word, why and until when, as one phrase. */
export function describeRunRaise(raise: RunRaise): string {
  const by = actorAddress(raise.actor) ?? 'somebody unnamed';
  const source = raise.source === null ? '' : ` on the word in ${raise.source}`;
  return `raised by ${by}${source} until ${raise.until}: ${raise.reason}`;
}
