import { CodedError } from '../../../src/coded-error.ts';

export type InstallableReleaseErrorCode =
  | 'installable-release-declaration-invalid'
  | 'installable-release-file-missing'
  | 'installable-release-file-undeclared'
  | 'installable-release-file-unsafe'
  | 'installable-release-key-invalid'
  | 'installable-release-key-missing'
  | 'installable-release-key-unknown'
  | 'installable-release-unverified'
  | 'installable-release-invalid';

/** A release that was not sealed or did not verify; callers branch on `code`. */
export class InstallableReleaseError extends CodedError<InstallableReleaseErrorCode> {}
