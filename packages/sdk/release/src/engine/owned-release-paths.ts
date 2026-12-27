import { MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH } from '../contract/environment.ts';
import { processNameLink } from '../supervisor/named-launcher.ts';
import { SYSTEMD_UNIT_ARTIFACT_DIRECTORY } from '../supervisor/systemd-boot-binding.ts';
import { PREPARED_IGNORED_RELATIVE_PATH } from './prepared-ignored.ts';

export const RUNTIME_MANIFEST_RELATIVE_PATH = '.release/runtime-manifest.json';

const FIXED_ENGINE_OWNED_UNTRACKED_PATHS: readonly string[] = [
  '.release.json',
  // Retired engine evidence remains owned; removal must not weaken drift guards.
  '.release/runtime-generation-recovery.json',
  MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  RUNTIME_MANIFEST_RELATIVE_PATH,
  PREPARED_IGNORED_RELATIVE_PATH,
];

export function createEngineOwnedReleasePaths(
  managedSystemdUnits: Iterable<string> = [],
  /*
   * The links that bind declared state into the release root. The engine writes
   * them, so they are engine-owned untracked entries exactly like the runtime
   * manifest — listing them here is what keeps the alternative from being a
   * hidden gitignore requirement on every consumer that declares state.
   */
  stateDirectories: Iterable<string> = [],
  managedJournalUnits: Iterable<string> = [],
  /** The kit-service descriptors the engine wrote into the release (`wireKitDescriptorPaths`). */
  wireDescriptors: Iterable<string> = [],
): ReadonlySet<string> {
  return new Set([
    ...FIXED_ENGINE_OWNED_UNTRACKED_PATHS,
    ...[...managedSystemdUnits].flatMap((unit) => [
      `${SYSTEMD_UNIT_ARTIFACT_DIRECTORY}/${unit}`,
      processNameLink(SYSTEMD_UNIT_ARTIFACT_DIRECTORY, unit),
    ]),
    ...[...managedJournalUnits].map(
      (unit) => `${SYSTEMD_UNIT_ARTIFACT_DIRECTORY}/${unit}.journal.conf`,
    ),
    ...[...stateDirectories].map((directory) => directory.replaceAll('\\', '/')),
    ...wireDescriptors,
  ]);
}

/**
 * Only exact engine-owned files are excluded from consumer drift, untracked (`??`) or ignored
 * (`!!`): a project that ignores `.release.json` still has the engine's file there. The line is
 * a `git status --porcelain -z` record (`porcelainLine`), so the path is never quoted.
 */
export function isEngineOwnedReleaseStatusLine(
  line: string,
  engineOwnedPaths: ReadonlySet<string> = createEngineOwnedReleasePaths(),
): boolean {
  const match = /^(?:\?\?|!!) (.+)$/su.exec(line);
  return match?.[1] !== undefined && engineOwnedPaths.has(match[1]);
}
