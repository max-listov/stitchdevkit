import type { ProcessInstance, probeProcessOwner } from 'stitchkit/process';

/**
 * The one question every node mechanism asks about a recorded holder: is the
 * process that wrote this lifetime still the one running under its pid?
 *
 * Production runs StitchKit's `probeProcessOwner`; a test injects a whole probe
 * with the same shape, so the decision a test exercises is the production
 * decision and only the evidence about the machine is replaced.
 */
export type ProcessOwnerProbe = typeof probeProcessOwner;

/**
 * Only proven absence frees a holder: a dead pid, another boot or a reused pid.
 * Unavailable evidence keeps the holder, because a slot given back on a guess
 * runs two writers at once.
 */
export async function holderIsGone(
  probe: ProcessOwnerProbe,
  pid: number,
  recorded: ProcessInstance | null | undefined,
): Promise<boolean> {
  return (await holderStatus(probe, pid, recorded)) === 'gone';
}

/**
 * The same question with its third answer named: `live` only for the recorded process itself,
 * `gone` only for proven absence, and `unknown` for everything between (unreadable evidence, a
 * living pid whose identity did not match), which a holder keeps and a reader reports.
 */
export async function holderStatus(
  probe: ProcessOwnerProbe,
  pid: number,
  recorded: ProcessInstance | null | undefined,
): Promise<'live' | 'gone' | 'unknown'> {
  const answer = await probe(pid, recorded);
  if (answer.liveness === 'gone') return 'gone';
  return answer.liveness === 'alive' && answer.identity === 'matched'
    ? 'live'
    : 'unknown';
}
