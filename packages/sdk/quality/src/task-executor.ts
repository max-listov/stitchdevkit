import { parentSessionAddress } from './participant-identity.ts';
import type { TaskCardParticipant } from './task-card-schema.ts';

/** The session that does a task. */
export interface TaskExecutor {
  /** The address as the journal has it, with the marker of a subagent when one signed. */
  readonly address: string;
  /** The session the address belongs to. Two of them are compared by `sessionKeyOf`: a name may change. */
  readonly session: string;
  readonly role: 'implemented' | 'led';
  readonly at: string;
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
