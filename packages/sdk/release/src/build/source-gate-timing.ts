import { z } from 'zod';
import { RunScratchCleanupOperationSchema } from '../../../src/run-scratch-cleanup-timing.ts';

/** Substeps belong to the source-gates envelope, never to the parallel stage sum. */
export const SourceGateOperationSchema = RunScratchCleanupOperationSchema.extend({
  id: z.enum([
    'workspace-acquire',
    'workspace-prepare',
    'gate-cache-restore',
    'gate-execution',
    'gate-cache-save',
    'source-digest',
    'tool-identity',
    'proof-lookup',
    'proof-record',
    ...RunScratchCleanupOperationSchema.shape.id.options,
  ]),
});
export type SourceGateOperation = z.infer<typeof SourceGateOperationSchema>;

export async function measureSourceGate<T>(
  operations: SourceGateOperation[],
  id: SourceGateOperation['id'],
  action: () => Promise<T>,
  /** What a successful operation says about its result; a failed one says its error. */
  describe?: (result: T) => string | null,
): Promise<T> {
  const startedAt = new Date();
  let detail: string | null = null;
  let status: SourceGateOperation['status'] = 'succeeded';
  try {
    const result = await action();
    detail = describe?.(result) ?? null;
    return result;
  } catch (error) {
    status = 'failed';
    detail = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    const finishedAt = new Date();
    operations.push({
      id,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      status,
      detail,
    });
  }
}
