import { z } from 'zod';
import { UtcInstantSchema } from './wire-primitives.ts';

export const RunScratchCleanupOperationSchema = z.object({
  id: z.enum(['process-lookup', 'process-termination', 'filesystem-removal']),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  status: z.enum(['succeeded', 'unknown', 'refused', 'failed']),
  detail: z.string().nullable(),
});
export type RunScratchCleanupOperation = z.infer<typeof RunScratchCleanupOperationSchema>;
export type ScratchCleanupObserver = (operation: RunScratchCleanupOperation) => void;

/** Measure an awaited operation, including its failed outcome. */
export async function measureScratchCleanup<T>(
  id: RunScratchCleanupOperation['id'],
  observe: ScratchCleanupObserver | undefined,
  action: () => Promise<T>,
  verdict: (value: T) => Pick<RunScratchCleanupOperation, 'status' | 'detail'>,
): Promise<T> {
  const startedAt = new Date();
  let outcome: Pick<RunScratchCleanupOperation, 'status' | 'detail'> = {
    status: 'failed',
    detail: null,
  };
  try {
    const value = await action();
    outcome = verdict(value);
    return value;
  } catch (error) {
    outcome.detail = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    const finishedAt = new Date();
    observe?.({
      id,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      ...outcome,
    });
  }
}
