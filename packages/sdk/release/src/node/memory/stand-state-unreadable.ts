import type { ReleaseMemoryStandKind } from './systemd-stand-control.ts';

/**
 * A supervisor whose state could not be read when the question was which stands it runs. An
 * unread supervisor is not one that runs nothing: answering `[]` there told an operator that
 * no declared stand was online to pause, when nobody had looked.
 */
export class StandStateUnreadableError extends Error {
  readonly code = 'stand-state-unreadable';
  readonly supervisor: ReleaseMemoryStandKind;
  readonly stands: readonly string[];

  constructor(input: {
    supervisor: ReleaseMemoryStandKind;
    stands: readonly string[];
    reason: string;
  }) {
    super(
      `stand-state-unreadable: ${input.supervisor} could not be read for ${input.stands.join(', ')} (${input.reason}); which of them run is unknown, not none`,
    );
    this.name = 'StandStateUnreadableError';
    this.supervisor = input.supervisor;
    this.stands = [...input.stands];
  }
}
