/**
 * Why an installed release is not accepted. A code per cause, so a caller and a test tell
 * "nothing to verify with" from "verified and wrong".
 */
export type InstalledReleaseRefusalCode =
  | 'receipt-layout'
  | 'origin-key-unavailable'
  | 'release-record-corrupt'
  | 'release-foreign-key'
  | 'release-signature-invalid'
  | 'release-revoked'
  | 'archive-missing'
  | 'archive-mismatch'
  | 'pin-points-elsewhere'
  | 'npm-manifest-unreadable'
  | 'npm-spec-invalid'
  | 'npm-version-not-exact'
  | 'npm-version-mismatch'
  | 'npm-lockfile-missing'
  | 'npm-lockfile-invalid'
  | 'npm-lockfile-mismatch'
  | 'npm-package-missing'
  | 'npm-installed-version-mismatch'
  | 'signed-release-key-required'
  | 'signed-release-key-invalid'
  | 'signed-release-fetch-failed';

export class InstalledReleaseRefusal extends Error {
  constructor(
    readonly code: InstalledReleaseRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'InstalledReleaseRefusal';
  }
}
