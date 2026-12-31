import type { IndexState } from '../node/observation/release-state-schema.ts';
import type { NodeReleaseLogs } from './contract.ts';

/**
 * The references the observation index of this machine has for a release: of its last event that has one. The
 * `logReference` of an event is one stage alone, the last of a release its cleanup, so the log is not named by it.
 */
export function releaseLogsOf(
  state: Pick<IndexState, 'records'>,
  release: { readonly id: string },
): NodeReleaseLogs {
  const events = state.records.flatMap((record) =>
    record.kind === 'event' && record.event.event.invocationId === release.id
      ? [record.event]
      : [],
  );
  const logs = events.flatMap(({ event }) =>
    event.eventType === 'release.lifecycle/v1' && event.payload.liveLogReference !== null
      ? [event.payload.liveLogReference]
      : [],
  );
  return {
    receipt:
      events.findLast((event) => event.receiptReference !== null)?.receiptReference ??
      null,
    log: logs.at(-1) ?? null,
  };
}
