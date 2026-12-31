import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { DevkitStepHandle } from './cli-steps.ts';
import { DEVKIT_PROGRAM } from './program-identity.ts';

/*
 * One command is one step, whatever programs its process was. A run that sleeps in the line
 * (`node/command-rest.ts`) comes back as a new program, and that one would begin a second step beside the first,
 * which nobody would ever end. StitchKit gives a step its id by itself, so the lines of the second one are
 * written aside, and the last of them ends the first.
 */

export const STEPS_ENVIRONMENT = 'STITCHKIT_STEPS';

const StepLineSchema = z.looseObject({
  id: z.string().min(1),
  at: UtcInstantSchema,
  state: z.string(),
});
const BegunStepSchema = StepLineSchema.extend({
  state: z.literal('running'),
  program: z.literal(DEVKIT_PROGRAM.name),
  pid: z.int(),
});

/** A step this process has begun, by its id and when it did. */
export interface BegunStep {
  readonly id: string;
  readonly at: string;
}

function linesOf(file: string): unknown[] {
  try {
    return readFileSync(file, 'utf8').split('\n').map(parseJsonOrNull);
  } catch {
    // tolerates: a step nobody can read is told by the program that wakes as one of its own.
    return [];
  }
}

/** The step this process has begun and not ended; `null` when nobody asked to be told. */
export function begunStep(
  environment: Readonly<Record<string, string | undefined>>,
): BegunStep | null {
  const file = environment[STEPS_ENVIRONMENT];
  if (file === undefined) return null;
  const own = linesOf(file)
    .map((line) => BegunStepSchema.safeParse(line))
    .findLast((line) => line.success && line.data.pid === process.pid);
  return own?.success ? { id: own.data.id, at: own.data.at } : null;
}

/** Go on with a step: what `open` begins is not told, and its end is the end of the step that was begun before. */
export function continueStep(
  begun: BegunStep,
  environment: Record<string, string | undefined>,
  open: () => DevkitStepHandle | null,
): DevkitStepHandle | null {
  const told = environment[STEPS_ENVIRONMENT];
  if (told === undefined) return open();
  const directory = mkdtempSync(path.join(tmpdir(), '.stitchdevkit-step-'));
  const aside = path.join(directory, 'steps.jsonl');
  environment[STEPS_ENVIRONMENT] = aside;
  let step: DevkitStepHandle | null;
  try {
    step = open();
  } finally {
    environment[STEPS_ENVIRONMENT] = told;
  }
  /* After the listener of the step itself, which ends one that nobody ended. */
  process.once('exit', () => {
    try {
      const ended = StepLineSchema.safeParse(
        linesOf(aside).findLast((line) => line !== null),
      );
      if (!ended.success || ended.data.state === 'running') return;
      const { at } = ended.data;
      const durationMs = Math.max(0, Date.parse(at) - Date.parse(begun.at));
      appendFileSync(
        told,
        `${JSON.stringify({ ...ended.data, id: begun.id, durationMs })}\n`,
      );
    } catch {
      // tolerates: a line that cannot be written costs the line and never the command.
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  return step;
}
