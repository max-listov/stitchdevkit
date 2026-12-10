import { z } from 'zod';
import { errnoCodeOf } from '../../../../src/os-errno.ts';
import { zodIssueLine } from '../../../../src/zod-issue-line.ts';
import { ObservationIndexRefusedError } from '../observation/release-state.ts';
import type { IndexState } from '../observation/release-state-schema.ts';
import type { NodeTargetsObservation } from './targets-contract.ts';

/*
 * Turns a failure to read the node's release observation index into the `unavailable` answer of
 * `node-targets-read`. Kept apart from the contract, which browser-safe subpaths import: reading
 * the index needs the filesystem.
 */

const FORBIDDEN_ERRNO: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);

/**
 * The reported shape of a failure to read the index, or `null` when the failure is not one of
 * reading, parsing or validating it (a defect in the code, which the caller must not answer).
 */
export function observationUnavailable(error: unknown): NodeTargetsObservation | null {
  if (error instanceof ObservationIndexRefusedError)
    return { status: 'unavailable', reason: error.reason, detail: error.message };
  if (error instanceof z.ZodError)
    return {
      status: 'unavailable',
      reason: 'observation-index-invalid',
      detail: `the index does not match its schema: ${zodIssueLine(error)}`,
    };
  if (error instanceof SyntaxError)
    return {
      status: 'unavailable',
      reason: 'observation-index-invalid',
      detail: `the index is not JSON: ${error.message}`,
    };
  const code = errnoCodeOf(error);
  if (code === undefined || !code.startsWith('E')) return null;
  return {
    status: 'unavailable',
    reason: FORBIDDEN_ERRNO.has(code)
      ? 'observation-index-forbidden'
      : 'observation-index-unreadable',
    detail: `the index could not be read (${code})`,
  };
}

/**
 * Reads the index, answering a failure to read, parse or validate it as `unavailable` with its
 * cause written to the service journal; any other failure is thrown.
 */
export async function readObservationOrUnavailable(
  read: () => Promise<{ state: IndexState }>,
): Promise<{ state: IndexState } | NodeTargetsObservation> {
  try {
    return await read();
  } catch (error) {
    // tolerates: a read, parse or schema failure of the index is said as `unavailable` and logged; any other failure is thrown.
    const unavailable = observationUnavailable(error);
    if (unavailable === null) throw error;
    console.error('node-targets-observation-unavailable:', error);
    return unavailable;
  }
}
