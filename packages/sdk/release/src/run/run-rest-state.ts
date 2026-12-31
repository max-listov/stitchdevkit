import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/** What a waiting run knows of its wait, kept while it is another program (`run-rest-program.ts`). */
export const ResumedRestSchema = z.object({
  schema: z.literal('run-rest-state/v1'),
  stateRoot: z.string().min(1),
  waitId: z.uuid(),
  /** The open file whose kernel lock proves the run alive (`queue-lease.ts`). */
  leaseFd: z.int().min(3),
  /** When the run was asked for. */
  queuedAt: UtcInstantSchema,
  /** The wait its caller named, and by how much raised runs made it longer. */
  seconds: z.number().positive(),
  extensionMs: z.number().min(0),
  waitedMs: z.number().min(0),
  /** After how long it last said that it waits. */
  saidMs: z.number(),
  /** The scope its command will start in, as the line shows it. */
  scope: z.object({ unit: z.string(), manager: z.enum(['user', 'system']) }).nullable(),
  /** Whom it waited for so far, and the most of them that are kept (`createWaitLog`). */
  waits: z.array(
    z.object({
      resource: z.string().nullable(),
      holders: z
        .array(
          z.object({
            id: z.string().nullable(),
            label: z.string().nullable(),
            project: z.string().nullable(),
            deliveries: z.array(z.string()),
          }),
        )
        .nullable(),
      from: z.number(),
    }),
  ),
  mostWaits: z.int().positive(),
  /** The step it is told as to whoever started it (`cli/step-continued.ts`). */
  step: z.object({ id: z.string().min(1), at: UtcInstantSchema }).nullable(),
  /** Variables of Bun the sleeper does not get, for the program it becomes. */
  hidden: z.record(z.string(), z.string()),
  /** The signal it was told to end by while it slept. */
  signal: z.enum(['SIGINT', 'SIGTERM', 'SIGHUP']).nullable(),
});
export type ResumedRest = z.infer<typeof ResumedRestSchema>;
