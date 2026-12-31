import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { type RunExpected, readRunExpected } from './run-expected.ts';
import type { RunRaises } from './run-raises.ts';

/**
 * The same check asked for twice by the same session, while the first one still waits.
 *
 * A session that started its check again left the first one in the line, and both took a place in turn:
 * 464 restarts within a minute in one day of a shared machine. A run that waits has read no source yet, so
 * the later one answers for both. It takes the place of the earlier one in the line, and that one ends with
 * the reason. A run that works already is never touched.
 *
 * A file of its own (`repeat-<waitId>.json` under `run-places/`), as every record there is: a waiter without
 * one was put in the line by an earlier DevKit, which would not learn that it was replaced.
 */
const RunRepeatSchema = z.object({
  schema: z.literal('run-repeat/v1'),
  id: z.uuid(),
  /** What has to be equal for two runs to be the same check. */
  key: z.string().min(1),
  /** The process of the run that took its place in the line; `null` while it stands there itself. */
  supersededBy: z.int().positive().nullable(),
});

/** Where a waiting run is told that a later one took its place. */
export const repeatFile = (stateRoot: string, id: string): string =>
  path.join(stateRoot, 'run-places', `repeat-${z.uuid().parse(id)}.json`);

/** What a shell changes from one command to the next by itself. */
const PASSING_VARIABLES = new Set(['_', 'OLDPWD', 'SHLVL']);

/** Who started a run, when that is one session or one person; two unnamed sessions are not one. */
const starterOf = (actor: Actor | null): string | null =>
  actor?.kind === 'agent' ? actor.address : actor?.kind === 'human' ? actor.name : null;

/**
 * What makes two runs one check: who asks, the label, the directory, the command and the environment it
 * reads. `null` when one of them is not known: such a run is never taken for another.
 */
export function repeatKeyOf(run: {
  actor: Actor | null;
  label: string;
  project: string | null;
  cwd: string | null;
  command: string | undefined;
  needs: readonly string[];
  deliveries: readonly string[];
  environment: Readonly<Record<string, string | undefined>>;
}): string | null {
  const starter = starterOf(run.actor);
  if (starter === null || run.cwd === null || run.command === undefined) return null;
  return canonicalDigest({
    starter,
    label: run.label,
    project: run.project,
    cwd: run.cwd,
    command: run.command,
    needs: [...run.needs].sort(),
    deliveries: [...run.deliveries].sort(),
    environment: Object.entries(run.environment)
      .flatMap(([name, value]) =>
        value === undefined || PASSING_VARIABLES.has(name) ? [] : [[name, value]],
      )
      .sort(([left = ''], [right = '']) => (left < right ? -1 : 1)),
  });
}

/** Written under the admission lock, in the directory the waiter record made. */
export async function writeRunRepeat(
  stateRoot: string,
  id: string,
  repeat: { key: string; supersededBy: number | null },
): Promise<void> {
  await writeFileAtomic(
    repeatFile(stateRoot, id),
    `${JSON.stringify(RunRepeatSchema.parse({ schema: 'run-repeat/v1', id, ...repeat }), null, 2)}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

async function readRunRepeat(
  stateRoot: string,
  id: string,
): Promise<z.infer<typeof RunRepeatSchema> | null> {
  const raw = await readFile(repeatFile(stateRoot, id), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  return raw === null ? null : RunRepeatSchema.parse(JSON.parse(raw));
}

interface Waiting {
  readonly waitId: string;
  readonly pid: number;
  readonly waitingSince: string;
}

/**
 * Take the place in the line of every waiting run that is the same check. Called under the admission lock
 * by the later one, which leaves out what it replaced when it writes the line. One raised by its own name
 * stays: a person put that run first and not its command.
 */
export async function supersedeRepeats<Waiter extends Waiting>(
  stateRoot: string,
  by: { pid: number; key: string | null | undefined },
  line: readonly Waiter[],
  raises: RunRaises,
): Promise<
  { replaced: Waiter[]; since: string | null } & Pick<
    RunExpected,
    'passed' | 'shortOfMemory'
  >
> {
  const { key, pid } = by;
  const raised = new Set(
    raises.raises.flatMap(({ target }) => (target.kind === 'run' ? [target.waitId] : [])),
  );
  const asked = key ? line.filter(({ waitId }) => !raised.has(waitId)) : [];
  const read = await Promise.all(
    asked.map(async (waiter) => ({
      waiter,
      repeat: await readRunRepeat(stateRoot, waiter.waitId),
      expected: await readRunExpected(stateRoot, waiter.waitId),
    })),
  );
  const same = read.filter(({ repeat }) => repeat !== null && repeat.key === key);
  for (const { waiter } of same)
    if (key) await writeRunRepeat(stateRoot, waiter.waitId, { key, supersededBy: pid });
  const replaced = same.map(({ waiter }) => waiter);
  return {
    replaced,
    since: replaced.map(({ waitingSince }) => waitingSince).sort()[0] ?? null,
    passed: Math.max(0, ...same.map(({ expected }) => expected?.passed ?? 0)),
    shortOfMemory:
      same
        .flatMap(({ expected }) => expected?.shortOfMemory ?? [])
        .sort((left, right) => left.since.localeCompare(right.since))[0] ?? null,
  };
}

/** Why a waiting run ends without its place, or `null` when nobody took it. */
export async function supersededRefusal(
  stateRoot: string,
  waitId: string | undefined,
): Promise<{ reason: string; detail: string } | null> {
  if (waitId === undefined) return null;
  const by = (await readRunRepeat(stateRoot, waitId))?.supersededBy ?? null;
  return by === null
    ? null
    : {
        reason: 'run-superseded',
        detail: `the same command was started again from this session, and that run (PID ${by}) took this one's place in the line. Read its result; do not start this one again.`,
      };
}

export async function removeRunRepeat(stateRoot: string, id: string): Promise<void> {
  await rm(repeatFile(stateRoot, id), { force: true });
}
