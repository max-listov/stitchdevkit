import type { StageCapture } from '../../engine/command.ts';
import type { HostAppRow } from '../contract.ts';
import type { HostAppsProfile } from '../profile.ts';
import type { HostAppsReadOptions, HostAppsSleep } from '../read-options.ts';
import type { Pm2HostProcess } from './process.ts';

export type ResolvedPm2Process =
  | { status: 'ok'; process: Pm2HostProcess; row: HostAppRow; revisionSha256: string }
  | { status: 'not-found' | 'ambiguous-target' | 'unavailable' };

type UnresolvedPm2Process = Exclude<ResolvedPm2Process, { status: 'ok' }>;

/** What the reads and the restart of the PM2 operator share: the node's PM2 and how to find one target. */
export interface Pm2OperatorContext {
  readonly profile: HostAppsProfile;
  readonly capture: StageCapture;
  readonly pm2: string;
  readonly sleep?: HostAppsSleep | undefined;
  resolve(target: string, options?: HostAppsReadOptions): Promise<ResolvedPm2Process>;
}

/**
 * Why a read of one target has no answer: PM2 itself did not answer (`unavailable`), or it
 * answered and the target is not a single, readable process. A silent supervisor must not
 * read as a missing app.
 */
export function unresolvedTargetReason(selected: UnresolvedPm2Process) {
  switch (selected.status) {
    case 'ambiguous-target':
      return 'ambiguous-target';
    case 'unavailable':
      return 'inventory-unavailable';
    case 'not-found':
      return 'target-unavailable';
  }
}
