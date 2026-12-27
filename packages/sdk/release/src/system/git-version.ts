import { z } from 'zod';
import {
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { commandEnvironment } from '../engine/command.ts';

/**
 * Minimum Git version required on a release node.
 *
 * `git worktree list --porcelain -z` was introduced in Git 2.36.0 (April 2022
 * release notes: NUL-terminated porcelain output for `git worktree list`).
 * Candidate inventory uses it during `prepare` and cleanup; older Git exits 129.
 */
export const MINIMUM_GIT_VERSION = '2.36.0';

const GIT_VERSION_PROBE_TIMEOUT_MS = 10_000;
const GIT_VERSION_PROBE_MAX_BYTES = 4_096;

const SupportedGitVersionSchema = z.strictObject({
  status: z.literal('supported'),
  version: z.string().min(1),
  minimum: z.string().min(1),
});

const UnknownGitVersionSchema = z.strictObject({
  status: z.literal('unknown'),
  minimum: z.string().min(1),
  detail: z.string().min(1),
});

const RefusedGitVersionSchema = z.strictObject({
  status: z.literal('refused'),
  refusal: z.enum(['git-version-unsupported', 'git-version-unavailable']),
  found: z.string().min(1).nullable(),
  minimum: z.string().min(1),
  detail: z.string().min(1),
});

export const GitVersionCapabilitySchema = z.discriminatedUnion('status', [
  SupportedGitVersionSchema,
  UnknownGitVersionSchema,
  RefusedGitVersionSchema,
]);
export type GitVersionCapability = z.infer<typeof GitVersionCapabilitySchema>;
type ObservedGitVersionCapability = Exclude<GitVersionCapability, { status: 'unknown' }>;

interface ParsedGitVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

/** Parse `git --version` output such as `git version 2.34.1` or `2.39.5 (Apple Git-154)`. */
export function parseGitVersion(output: string): ParsedGitVersion | null {
  const match = /\b(\d+)\.(\d+)(?:\.(\d+))?\b/.exec(output);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null;
  }
  const raw =
    match[3] === undefined ? `${major}.${minor}.0` : `${major}.${minor}.${patch}`;
  return { major, minor, patch, raw };
}

function compareGitVersions(
  left: Pick<ParsedGitVersion, 'major' | 'minor' | 'patch'>,
  right: Pick<ParsedGitVersion, 'major' | 'minor' | 'patch'>,
): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

function parsedMinimumGitVersion(): ParsedGitVersion {
  const parsed = parseGitVersion(MINIMUM_GIT_VERSION);
  if (parsed === null)
    throw new Error(`Invalid MINIMUM_GIT_VERSION constant: ${MINIMUM_GIT_VERSION}`);
  return parsed;
}
const MINIMUM_PARSED = parsedMinimumGitVersion();

/** Evaluate a `git --version` string against `MINIMUM_GIT_VERSION`. */
export function inspectGitVersionOutput(
  output: string | null,
): ObservedGitVersionCapability {
  if (output === null) {
    return {
      status: 'refused',
      refusal: 'git-version-unavailable',
      found: null,
      minimum: MINIMUM_GIT_VERSION,
      detail: `git-version-unavailable: git version could not be read; git ${MINIMUM_GIT_VERSION} or newer is required (needed for \`git worktree list --porcelain -z\`)`,
    };
  }
  const parsed = parseGitVersion(output);
  if (parsed === null) {
    const trimmed = output.trim() || '(empty output)';
    return {
      status: 'refused',
      refusal: 'git-version-unavailable',
      found: trimmed,
      minimum: MINIMUM_GIT_VERSION,
      detail: `git-version-unavailable: could not parse git version from "${trimmed}"; git ${MINIMUM_GIT_VERSION} or newer is required (needed for \`git worktree list --porcelain -z\`)`,
    };
  }
  if (compareGitVersions(parsed, MINIMUM_PARSED) < 0) {
    return {
      status: 'refused',
      refusal: 'git-version-unsupported',
      found: parsed.raw,
      minimum: MINIMUM_GIT_VERSION,
      detail: `git-version-unsupported: found git ${parsed.raw}, minimum required is ${MINIMUM_GIT_VERSION} (needed for \`git worktree list --porcelain -z\`); upgrade git to ${MINIMUM_GIT_VERSION} or newer`,
    };
  }
  return {
    status: 'supported',
    version: parsed.raw,
    minimum: MINIMUM_GIT_VERSION,
  };
}

/**
 * Resolve host git capability from an optional `git --version` reading.
 * An omitted reading stays `unknown` rather than claiming `supported`.
 */
export function resolveGitCapability(
  gitVersion: string | null | undefined,
): GitVersionCapability {
  if (gitVersion === undefined) {
    return {
      status: 'unknown',
      minimum: MINIMUM_GIT_VERSION,
      detail: `git version was not provided; git ${MINIMUM_GIT_VERSION} or newer is required (needed for \`git worktree list --porcelain -z\`)`,
    };
  }
  return inspectGitVersionOutput(gitVersion);
}

/**
 * Read raw `git --version` output on this host using the same `bounded-system` PATH policy
 * release stages use, or `null` when git cannot be queried.
 */
export async function readGitVersionOutput(): Promise<string | null> {
  const bounded = commandEnvironment({ pathPolicy: 'bounded-system' });
  try {
    const result = await runFiniteCommand({
      argv: ['git', '--version'],
      cwd: process.cwd(),
      environment: declaredEnvironment(bounded),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: GIT_VERSION_PROBE_MAX_BYTES } },
      timeoutMs: GIT_VERSION_PROBE_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) return null;
    return commandText(result, 'stdout', { trim: true, invalid: 'replace' });
  } catch (error) {
    if (overranCommandBound(error, 'timeout')) return null;
    // tolerates: missing git executable (ENOENT); caller judges null as git-version-unavailable.
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function assertGitVersionSupported(
  readVersion: () => Promise<string | null> = () => readGitVersionOutput(),
): Promise<void> {
  const verdict = inspectGitVersionOutput(await readVersion());
  if (verdict.status === 'refused') throw new Error(verdict.detail);
}

/**
 * Evaluate the node's git availability and version as a first-host readiness check.
 *
 * When `hasGit` is supplied and returns `false`, reports `missing` rather than probing
 * `git --version`; otherwise reads the version output (defaulting to `readGitVersionOutput`)
 * and reports `ready` or `conflicting`.
 */
export async function gitVersionCheck(
  input: {
    hasGit?: () => Promise<boolean>;
    readVersion?: () => Promise<string | null>;
  } = {},
): Promise<{
  id: 'git-version';
  status: 'ready' | 'missing' | 'conflicting';
  detail: string;
  remediation: string | null;
}> {
  if (input.hasGit && !(await input.hasGit())) {
    return {
      id: 'git-version',
      status: 'missing',
      detail: `git-version-unavailable: git is missing; git ${MINIMUM_GIT_VERSION} or newer is required`,
      remediation: `Install git ${MINIMUM_GIT_VERSION} or newer and expose it on the bounded system PATH`,
    };
  }
  const output = input.readVersion
    ? await input.readVersion()
    : await readGitVersionOutput();
  const verdict = inspectGitVersionOutput(output);
  if (verdict.status === 'supported') {
    return {
      id: 'git-version',
      status: 'ready',
      detail: `git ${verdict.version} meets the minimum required ${verdict.minimum}`,
      remediation: null,
    };
  }
  return {
    id: 'git-version',
    status: 'conflicting',
    detail: verdict.detail,
    remediation: `Upgrade git on this node to ${verdict.minimum} or newer`,
  };
}
