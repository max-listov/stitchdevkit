import path from 'node:path';
import { isGitSha } from '../../../src/wire-primitives.ts';

export const CANONICAL_RELEASE_ENV_PREFIX = 'DEVKIT';

const RELEASE_ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const PRIOR_RELEASE_SHA_KEY_PATTERN = /^([A-Z][A-Z0-9_]*)_RELEASE_SHA$/;

/** The four fixed environment variable names a release generation binds to its process. */
export interface ReleaseEnvironmentNames {
  readonly prefix: string;
  readonly canonical: boolean;
  readonly sha: string;
  readonly root: string;
  readonly stateRoot: string;
  readonly identityFile: string;
  readonly all: readonly [string, string, string, string];
}

/** Observed release identity extracted from a live process environment or retained binding. */
export interface ObservedReleaseBinding {
  readonly prefix: string;
  readonly canonical: boolean;
  readonly sha: string;
  readonly releaseRoot: string;
  readonly stateRoot?: string;
}

/** Build the four fixed release environment names for one uppercase prefix. */
export function releaseEnvironmentNames(
  prefix = CANONICAL_RELEASE_ENV_PREFIX,
): ReleaseEnvironmentNames {
  if (!RELEASE_ENV_PREFIX_PATTERN.test(prefix))
    throw new Error(`Invalid release environment prefix: ${prefix}`);
  const sha = `${prefix}_RELEASE_SHA`;
  const root = `${prefix}_RELEASE_ROOT`;
  const stateRoot = `${prefix}_RELEASE_STATE_ROOT`;
  const identityFile = `${prefix}_RELEASE_IDENTITY_FILE`;
  return {
    prefix,
    canonical: prefix === CANONICAL_RELEASE_ENV_PREFIX,
    sha,
    root,
    stateRoot,
    identityFile,
    all: [sha, root, stateRoot, identityFile],
  };
}

export const CANONICAL_RELEASE_ENV_NAMES: ReleaseEnvironmentNames =
  releaseEnvironmentNames(CANONICAL_RELEASE_ENV_PREFIX);

/**
 * Identify a single non-canonical `<PREFIX>_RELEASE_*` binding triplet carried by a live
 * predecessor or retained release record from an earlier engine identity.
 *
 * Returns `null` whenever any canonical `DEVKIT_RELEASE_*` name is present or no complete
 * `(SHA, ROOT, STATE_ROOT)` triplet is observed. Refuses multiple distinct complete prefixes.
 */
export function readPriorReleaseEnvironmentPrefix(
  environment: Readonly<Record<string, unknown>>,
): string | null {
  if (CANONICAL_RELEASE_ENV_NAMES.all.some((name) => environment[name] !== undefined))
    return null;
  const matched: string[] = [];
  for (const key of Object.keys(environment)) {
    const match = PRIOR_RELEASE_SHA_KEY_PATTERN.exec(key);
    const prefix = match?.[1];
    if (!prefix || prefix === CANONICAL_RELEASE_ENV_PREFIX) continue;
    const sha = environment[`${prefix}_RELEASE_SHA`];
    const root = environment[`${prefix}_RELEASE_ROOT`];
    const stateRoot = environment[`${prefix}_RELEASE_STATE_ROOT`];
    if (
      typeof sha === 'string' &&
      isGitSha(sha) &&
      typeof root === 'string' &&
      path.isAbsolute(root) &&
      typeof stateRoot === 'string' &&
      path.isAbsolute(stateRoot)
    )
      matched.push(prefix);
  }
  if (matched.length === 0) return null;
  if (matched.length > 1)
    throw new Error(
      `Ambiguous prior release binding environment prefixes: ${matched.sort().join(', ')}`,
    );
  return matched[0] ?? null;
}

/**
 * Resolve the fixed release environment names for validation or capture.
 *
 * New candidates always use `CANONICAL_RELEASE_ENV_NAMES`. Historical predecessors may opt in
 * to one authenticated prior prefix during the transition window.
 */
export function resolveReleaseEnvironmentNames(
  environment: Readonly<Record<string, unknown>>,
  allowPriorPrefix: boolean,
): ReleaseEnvironmentNames {
  if (!allowPriorPrefix) return CANONICAL_RELEASE_ENV_NAMES;
  const prior = readPriorReleaseEnvironmentPrefix(environment);
  return prior ? releaseEnvironmentNames(prior) : CANONICAL_RELEASE_ENV_NAMES;
}

/** Read a canonical or complete prior-prefix release binding from a process environment. */
export function readObservedReleaseBinding(
  environment: Readonly<Record<string, unknown>>,
): ObservedReleaseBinding | null {
  if (
    environment[CANONICAL_RELEASE_ENV_NAMES.sha] !== undefined ||
    environment[CANONICAL_RELEASE_ENV_NAMES.root] !== undefined
  ) {
    const sha = environment[CANONICAL_RELEASE_ENV_NAMES.sha];
    const root = environment[CANONICAL_RELEASE_ENV_NAMES.root];
    const stateRoot = environment[CANONICAL_RELEASE_ENV_NAMES.stateRoot];
    if (
      typeof sha === 'string' &&
      isGitSha(sha) &&
      typeof root === 'string' &&
      path.isAbsolute(root)
    ) {
      return {
        prefix: CANONICAL_RELEASE_ENV_PREFIX,
        canonical: true,
        sha,
        releaseRoot: root,
        ...(typeof stateRoot === 'string' && path.isAbsolute(stateRoot)
          ? { stateRoot }
          : {}),
      };
    }
    return null;
  }
  const prior = readPriorReleaseEnvironmentPrefix(environment);
  if (!prior) return null;
  const names = releaseEnvironmentNames(prior);
  const sha = environment[names.sha];
  const root = environment[names.root];
  const stateRoot = environment[names.stateRoot];
  if (
    typeof sha !== 'string' ||
    typeof root !== 'string' ||
    typeof stateRoot !== 'string'
  )
    return null;
  return {
    prefix: prior,
    canonical: false,
    sha,
    releaseRoot: root,
    stateRoot,
  };
}
