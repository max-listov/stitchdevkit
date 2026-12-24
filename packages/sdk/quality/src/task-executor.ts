import { isRouteKey } from './participant-identity.ts';
import type { TaskCardParticipant } from './task-card-schema.ts';

/** The session that does a task. */
export interface TaskExecutor {
  /** The address as the journal has it, with the marker of a subagent when one signed. */
  readonly address: string;
  /** The session the address belongs to. */
  readonly session: string;
  readonly role: 'implemented' | 'led';
  readonly at: string;
}

/**
 * The session an address belongs to: the address without its subagent marker segments.
 *
 * A marker (`<machine>:<session>/<worker>`, `<machine>:app/<uuid>/<worker>`) records provenance
 * under the parent session and is not a session of its own (`isRouteKey`). So a marker alone
 * does not make a second executor: one session signing `…/w1`, `…/w2` is still one session.
 * An address that is not a route key is its own parent.
 */
function parentSessionAddress(address: string): string {
  if (!isRouteKey(address)) return address;
  const colon = address.indexOf(':');
  const segments = address.slice(colon + 1).split('/');
  const kept = segments[0] === 'app' ? segments.slice(0, 2) : segments.slice(0, 1);
  return `${address.slice(0, colon + 1)}${kept.join('/')}`;
}

/**
 * Who does the task: the newest `implemented` or `led` row of its journal, which is append-only.
 *
 * `authored`, `edited`, `validated` and `handed-over` say who wrote, corrected, checked or passed the
 * task on, and none of them does it. `null` when nobody took it, or when the newest such row is a
 * person or names no address: an older session must not answer for work that has left it.
 */
export function taskExecutor(
  participants: readonly TaskCardParticipant[],
): TaskExecutor | null {
  const row = participants.findLast(
    ({ role }) => role === 'implemented' || role === 'led',
  );
  const address = row?.address?.trim();
  if (row === undefined || !address) return null;
  return {
    address,
    session: parentSessionAddress(address),
    role: row.role === 'led' ? 'led' : 'implemented',
    at: row.at,
  };
}
