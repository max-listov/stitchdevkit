import { CodedError } from '../../../../src/coded-error.ts';

export type DevStandErrorCode =
  | 'policy-unreadable'
  | 'state-unreadable'
  | 'stand-not-found'
  | 'stand-permanent'
  | 'stand-pinned'
  | 'stand-busy'
  | 'stand-active-run'
  | 'activity-unavailable'
  | 'recoverable-path-forbidden'
  | 'recoverable-path-symlink'
  | 'recoverable-path-cross-filesystem'
  | 'role-stop-failed'
  | 'role-quiescence-timeout'
  | 'role-start-failed'
  | 'insufficient-headroom'
  | 'lockfile-missing'
  | 'wake-command-failed'
  | 'readiness-failed'
  | 'pin-invalid';

/** A domain refusal of dev stand parking, waking, policy or state handling. */
export class DevStandError extends CodedError<DevStandErrorCode> {}
