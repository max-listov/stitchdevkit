import { CodedError } from '../../../src/coded-error.ts';

export type InstallableReleaseErrorCode =
  | 'installable-release-build-path'
  | 'installable-release-declaration-invalid'
  | 'installable-release-file-missing'
  | 'installable-release-file-undeclared'
  | 'installable-release-file-unsafe'
  | 'installable-release-identity-missing'
  | 'installable-release-key-exists'
  | 'installable-release-key-invalid'
  | 'installable-release-key-missing'
  | 'installable-release-license-missing'
  | 'installable-release-key-unknown'
  | 'installable-release-not-notarized'
  | 'installable-release-notary-incomplete'
  | 'installable-release-notary-missing'
  | 'installable-release-tree-dirty'
  | 'installable-release-unverified'
  | 'installable-release-incomplete'
  | 'installable-release-invalid';

/** A release that was not sealed or did not verify; callers branch on `code`. */
export class InstallableReleaseError extends CodedError<InstallableReleaseErrorCode> {}
