import { z } from 'zod';
import { RunProgressKindSchema } from './run-progress-contract.ts';
import { UtcInstantSchema } from './wire-primitives.ts';

const CHANGED_RUN = {
  schema: z.literal('run-change/v1'),
  /** The number of the run: the same in the queue, as a holder of a place and in the history. */
  id: z.uuid(),
  /** When this was written. */
  at: UtcInstantSchema,
  /** The run it was started inside. */
  parentId: z.uuid().nullable(),
  label: z.string().min(1).max(200),
  project: z.string().min(1).max(200).nullable(),
  kind: RunProgressKindSchema.nullable(),
  /** The task it is for, as its caller named it. */
  task: z.string().min(1).max(200).nullable(),
  cwd: z.string().min(1).max(4096).nullable(),
};

/** One thing that happened to a run. */
export const RunChangeSchema = z.discriminatedUnion('type', [
  /** It stands in the line for a place. A run that got its place at once has no such change. */
  z.object({ ...CHANGED_RUN, type: z.literal('queued') }),
  /** It went out of the line and never started: it gave up, was stopped, replaced or killed. */
  z.object({ ...CHANGED_RUN, type: z.literal('left') }),
  z.object({
    ...CHANGED_RUN,
    type: z.literal('started'),
    startedAt: UtcInstantSchema,
  }),
  z.object({
    ...CHANGED_RUN,
    type: z.literal('finished'),
    /** `aborted`: stopped from outside, or killed. `null`: it ended, and its launcher could not say how. */
    status: z.enum(['passed', 'failed', 'aborted']).nullable(),
    failedStep: z.string().min(1).max(200).nullable(),
    startedAt: UtcInstantSchema,
    /** Of a killed run it is the last time it was seen alive, at most about five seconds before its end. */
    finishedAt: UtcInstantSchema,
    durationMs: z.int().min(0),
  }),
]);
export type RunChange = z.infer<typeof RunChangeSchema>;

/** What happened to the runs of a node after a place in its journal. */
export const RunChangesPageSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    /** Oldest first. */
    changes: z.array(RunChangeSchema),
    /** Where the next reading goes on. */
    cursor: z.string().min(1),
    /** There are more after `cursor` already. */
    more: z.boolean(),
    /** Lines this version cannot read, passed over. */
    unreadable: z.int().min(0),
  }),
  /** What followed the cursor is not kept any more. `cursor` is the end of the journal now. */
  z.strictObject({ status: z.literal('expired'), cursor: z.string().min(1) }),
]);
export type RunChangesPage = z.infer<typeof RunChangesPageSchema>;
