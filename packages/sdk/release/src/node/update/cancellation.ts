import path from 'node:path';
import { createManagedFileBoundary, ManagedFileError } from 'stitchkit/files';
import { z } from 'zod';
import { createPathWatch } from '../../../../src/path-watch.ts';
import { NodeUpdateRefusal } from './refusal.ts';

export const NodeUpdateCancellationSchema = z.strictObject({
  schema: z.literal('node-update-cancellation/v1'),
  requested: z.literal(true),
});

export class NodeUpdateCancelled extends NodeUpdateRefusal {
  constructor(cause?: unknown) {
    super('operator-cancelled', { cause });
  }
}

export const NodeUpdateCancelledInstallSchema = z.strictObject({
  schema: z.literal('node-surface-install-terminal/v1'),
  status: z.literal('cancelled'),
  phase: z.literal('pre-switch'),
});

/** The child honours a scratch-owned request while preparing; switch ignores cancellation. */
export async function watchNodeUpdateCancellation(file: string) {
  const controller = new AbortController();
  const boundary = await createManagedFileBoundary({
    root: path.dirname(file),
    maxReadBytes: 256,
  });
  let reading = false;
  let again = false;
  let disposed = false;
  const read = async () => {
    if (reading) again = true;
    if (reading || disposed || controller.signal.aborted) return;
    reading = true;
    try {
      const value = await boundary.read(path.basename(file), {
        rejectSymlinks: true,
        singleLink: true,
        stable: true,
      });
      NodeUpdateCancellationSchema.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.bytes)),
      );
      controller.abort(new NodeUpdateCancelled());
    } catch (error) {
      if (!(error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND'))
        controller.abort(error);
    } finally {
      reading = false;
      if (again) {
        again = false;
        void read();
      }
    }
  };
  /* The updater writes the request once; what it wrote before the watch stood is read after it. */
  const watch = createPathWatch(() => void read());
  void watch.failed.then((error) => controller.abort(error));
  await watch.update([{ path: file }]);
  await read();
  return {
    signal: controller.signal,
    dispose() {
      disposed = true;
      watch.close();
    },
  };
}

/**
 * First SIGINT/SIGTERM becomes a cooperative request, never an installer group kill.
 * A second signal removes both listeners and re-raises itself so an operator can force exit.
 */
export function nodeUpdateCancellation(caller?: AbortSignal) {
  const controller = new AbortController();
  const signal = caller
    ? AbortSignal.any([caller, controller.signal])
    : controller.signal;
  let signalReceived = false;
  const onSignal = (received: NodeJS.Signals) => {
    if (signalReceived) {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.kill(process.pid, received);
      return;
    }
    signalReceived = true;
    controller.abort(new Error('operator cancelled node update'));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return {
    signal,
    abort(error?: unknown) {
      controller.abort(error ?? new NodeUpdateCancelled());
    },
    dispose() {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    },
  };
}
