import { type Presence, presenceOf } from 'stitchdevkit';
import {
  type ReleaseTransactionState,
  ReleaseTransactionStateSchema,
} from './contract.ts';
import { readRootOwnedFile } from './io.ts';

/**
 * What the transaction's own state file says, in three states that must not merge: no file
 * is nothing recorded yet, a file that cannot be read or does not validate is `unavailable`
 * (with the cause), and a valid file is the state. A failure record reads it to name the
 * stage the attempt stopped at; reading an unreadable file as "no state" would write a
 * measured-looking boundary that was never measured.
 */
export async function readRecordedState(
  stateFile: string,
  expectedUid = 0,
): Promise<Presence<ReleaseTransactionState>> {
  const read = await presenceOf(() =>
    readRootOwnedFile(stateFile, undefined, expectedUid),
  );
  if (read.status !== 'ok') return read;
  try {
    return {
      status: 'ok',
      value: ReleaseTransactionStateSchema.parse(JSON.parse(read.value)),
    };
  } catch (cause) {
    return { status: 'unavailable', cause };
  }
}

/** The sentence a failure record adds when the state it needed could not be read. */
export function unreadableStateNote(cause: unknown): string {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return `; the transaction state was unreadable (${reason}), so the recorded boundary is the earliest stage and was not measured`;
}
