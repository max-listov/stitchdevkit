import { writeSync } from 'node:fs';

/**
 * Write directly to stdout or stderr without letting a closed pipe throw during shutdown or
 * fatal exit. Using synchronous writes for every resident lifecycle line also preserves strict
 * emission order across `serving`, `stopping`, `loop-stalled`, `stopped`, `stop-failed`, and
 * `stop-overran` without racing an async `process.stdout` buffer.
 */
export function writeFdSyncSafely(fd: 1 | 2, text: string): void {
  try {
    writeSync(fd, text);
  } catch {
    // tolerates: a closed stdout or stderr pipe during shutdown or fatal exit cannot accept the line.
  }
}

/** Emit one `resident-node-read-lifecycle/v1` JSON line synchronously to stdout. */
export function writeResidentLifecycleLine(record: Record<string, unknown>): void {
  writeFdSyncSafely(
    1,
    `${JSON.stringify({
      schema: 'resident-node-read-lifecycle/v1',
      ...record,
    })}\n`,
  );
}
