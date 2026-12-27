import { isAbsolutePath } from '../../../src/absolute-path.ts';
import { isGitSha } from '../../../src/wire-primitives.ts';

export const CANONICAL_RELEASE_ENV_PREFIX = 'DEVKIT';

/** The fixed environment variable names a release generation binds to its process. */
interface ReleaseEnvironmentNames {
  readonly prefix: string;
  readonly sha: string;
  readonly root: string;
  readonly stateRoot: string;
  readonly identityFile: string;
  readonly gateHandoffDir: string;
  readonly all: readonly [string, string, string, string, string];
}

/** Observed release identity extracted from a live process environment or retained binding. */
interface ObservedReleaseBinding {
  readonly sha: string;
  readonly releaseRoot: string;
  readonly stateRoot?: string;
}

const CANONICAL_RELEASE_SHA = `${CANONICAL_RELEASE_ENV_PREFIX}_RELEASE_SHA`;
const CANONICAL_RELEASE_ROOT = `${CANONICAL_RELEASE_ENV_PREFIX}_RELEASE_ROOT`;
const CANONICAL_RELEASE_STATE_ROOT = `${CANONICAL_RELEASE_ENV_PREFIX}_RELEASE_STATE_ROOT`;
const CANONICAL_RELEASE_IDENTITY_FILE = `${CANONICAL_RELEASE_ENV_PREFIX}_RELEASE_IDENTITY_FILE`;
const CANONICAL_RELEASE_GATE_HANDOFF_DIR = `${CANONICAL_RELEASE_ENV_PREFIX}_RELEASE_GATE_HANDOFF_DIR`;

/** The fixed canonical `DEVKIT_RELEASE_*` environment variable names. */
export const CANONICAL_RELEASE_ENV_NAMES: ReleaseEnvironmentNames = {
  prefix: CANONICAL_RELEASE_ENV_PREFIX,
  sha: CANONICAL_RELEASE_SHA,
  root: CANONICAL_RELEASE_ROOT,
  stateRoot: CANONICAL_RELEASE_STATE_ROOT,
  identityFile: CANONICAL_RELEASE_IDENTITY_FILE,
  gateHandoffDir: CANONICAL_RELEASE_GATE_HANDOFF_DIR,
  all: [
    CANONICAL_RELEASE_SHA,
    CANONICAL_RELEASE_ROOT,
    CANONICAL_RELEASE_STATE_ROOT,
    CANONICAL_RELEASE_IDENTITY_FILE,
    CANONICAL_RELEASE_GATE_HANDOFF_DIR,
  ],
};

/** Read a canonical `DEVKIT_RELEASE_*` binding from a process environment. */
export function readObservedReleaseBinding(
  environment: Readonly<Record<string, unknown>>,
): ObservedReleaseBinding | null {
  const sha = environment[CANONICAL_RELEASE_ENV_NAMES.sha];
  const root = environment[CANONICAL_RELEASE_ENV_NAMES.root];
  const stateRoot = environment[CANONICAL_RELEASE_ENV_NAMES.stateRoot];
  if (
    typeof sha === 'string' &&
    isGitSha(sha) &&
    typeof root === 'string' &&
    isAbsolutePath(root)
  ) {
    return {
      sha,
      releaseRoot: root,
      ...(typeof stateRoot === 'string' && isAbsolutePath(stateRoot)
        ? { stateRoot }
        : {}),
    };
  }
  return null;
}
