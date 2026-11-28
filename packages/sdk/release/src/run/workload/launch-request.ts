import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { RunWorkloadError } from './errors.ts';
import {
  type WorkloadLaunchRequest,
  WorkloadLaunchRequestSchema,
} from './launch-contract.ts';

/** The largest request document the launcher reads: 1 MiB. */
export const MAX_REQUEST_BYTES = 1_048_576;

/**
 * Reads the launch request document at `file` and parses it.
 *
 * The file is opened without following a final symlink and must be a regular file within the
 * budget, so a request cannot be redirected to another path or inflated past the cap. The read
 * itself goes one byte past the budget: a file that grows after the size check is refused
 * rather than truncated. The bytes must be strict UTF-8 and satisfy the request schema;
 * anything else is the parser's own failure, not a default.
 */
export async function readWorkloadLaunchRequest(
  file: string,
  maxBytes: number = MAX_REQUEST_BYTES,
): Promise<WorkloadLaunchRequest> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const attributes = await handle.stat();
    if (!attributes.isFile() || attributes.size > maxBytes)
      throw new RunWorkloadError('run-workload-request-budget-exceeded');
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    for (;;) {
      const read = await handle.read(bytes, size, bytes.length - size, null);
      size += read.bytesRead;
      if (size > maxBytes)
        throw new RunWorkloadError('run-workload-request-budget-exceeded');
      if (read.bytesRead === 0) break;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(0, size),
    );
    return WorkloadLaunchRequestSchema.parse(JSON.parse(text));
  } finally {
    await handle.close();
  }
}
