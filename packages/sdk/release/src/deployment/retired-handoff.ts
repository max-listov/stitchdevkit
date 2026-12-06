import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { AbsolutePathSchema, isAbsolutePath } from '../../../src/absolute-path.ts';
import {
  canonicalJson,
  GitShaSchema,
  mkdirExactMode,
  parseJsonOrNull,
  withRunScratch,
} from '../../../src/index.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { SshAgentPolicySchema } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { nodeObservationStateRootForContext } from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { buildRemoteShellCommand } from '../transports/remote-shell.ts';
import { targetSsh } from '../transports/target-ssh.ts';
import {
  type DeploymentRetiredManifestResult,
  DeploymentRetiredManifestResultSchema,
  readRetiredDeploymentArtifactManifest,
} from './retired-manifest.ts';
import {
  type DeploymentRetirementState,
  DeploymentRetirementStateSchema,
  DeploymentRetirementSummarySchema,
  readBoundedRegularTextNoFollow,
  readDeploymentRetirementState,
} from './retirement-state.ts';

/** Environment variable holding the path to the sealed retired-deployment handoff JSON during relocation deploys. */
export const RETIRED_DEPLOYMENT_HANDOFF_ENV = 'DEVKIT_RETIRED_DEPLOYMENT_HANDOFF';

/**
 * Environment variable binding an engine-materialized retired-deployment handoff to the
 * canonical repository root being gated so unit tests on synthetic Git checkouts ignore it.
 */
export const RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV =
  'DEVKIT_RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT';

/** Clear both retired-deployment handoff variables from a child process environment. */
export function clearedRetiredHandoffEnvironment(): Record<string, undefined> {
  return {
    [RETIRED_DEPLOYMENT_HANDOFF_ENV]: undefined,
    [RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV]: undefined,
  };
}

/** Resolve symlinks on existing paths so macOS `/var` vs `/private/var` roots match reliably. */
export async function canonicalExistingPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await realpath(resolved);
  } catch {
    // tolerates: non-existent or unreadable paths fall back to lexical normalization.
    return resolved;
  }
}

const MAX_HANDOFF_BYTES = 64 * 1024;
const REMOTE_VERIFY_CONNECT_TIMEOUT_SECONDS = 15;
const DEFAULT_PREDECESSOR_TIMEOUT_MS = 15_000;

function hasAsciiControlOrSpace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

const SafeRemoteHostSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) => !value.startsWith('-') && !hasAsciiControlOrSpace(value),
    'sshHost must be a non-empty host name without leading "-" or whitespace/control characters',
  );

const RetiredHandoffNodeTargetSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('local'),
  }),
  z.strictObject({
    mode: z.literal('ssh'),
    sshHost: SafeRemoteHostSchema,
    sshAgent: SshAgentPolicySchema.optional(),
  }),
]);

export const RetiredDeploymentHandoffSchema = z.strictObject({
  schema: z.literal('retired-deployment-handoff/v1'),
  identity: ReleaseObservationIdentitySchema,
  runtimeRoot: AbsolutePathSchema,
  retiredRuntimeRoot: AbsolutePathSchema.nullable(),
  retiredReleaseSha: GitShaSchema,
  retirement: DeploymentRetirementSummarySchema,
  nodeTarget: RetiredHandoffNodeTargetSchema,
});
export type RetiredDeploymentHandoff = z.infer<typeof RetiredDeploymentHandoffSchema>;

/** In-process test override for local node state paths; never read from JSON or env. */
export interface RetiredHandoffLocalLocation {
  readonly stateRoot: string;
  readonly catalogFile: string;
  readonly observationStateRoot?: string | undefined;
}

export interface ReadRetiredDeploymentHandoffOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly expectedIdentity?: ReleaseObservationIdentity;
  readonly expectedRuntimeRoot?: string;
  readonly expectedSshHost?: string;
  /**
   * Repository root being checked by the caller. When `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT`
   * is present in `env` and names a different canonical repository root, the ambient handoff is
   * treated as out of scope (`null`) so unit tests on synthetic checkouts stay isolated.
   */
  readonly repositoryRoot?: string;
}

export interface VerifyRetiredDeploymentHandoffOptions {
  readonly expectedIdentity: ReleaseObservationIdentity;
  readonly expectedRuntimeRoot?: string;
  readonly expectedSshHost?: string;
  readonly signal?: AbortSignal;
  readonly remoteCommand?: string;
  readonly localLocation?: RetiredHandoffLocalLocation;
}

export interface ResolveDeploymentPredecessorCommitOptions {
  readonly expectedIdentity: ReleaseObservationIdentity;
  readonly expectedRuntimeRoot?: string;
  readonly expectedSshHost?: string;
  readonly repositoryRoot?: string;
  readonly readLive: (signal: AbortSignal) => Promise<string>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly verifyOnNode?: boolean;
  readonly remoteCommand?: string;
  readonly localLocation?: RetiredHandoffLocalLocation;
}

export interface ProbeRetiredDeploymentHandoffInput {
  readonly identity: ReleaseObservationIdentity | null;
  /**
   * Expected target runtime root. When omitted or `null`, accepts the node-assigned
   * `runtimeRoot` reported by `apps deployment-retirement-state`.
   */
  readonly runtimeRoot?: string | null;
  readonly target:
    | { readonly mode: 'local'; readonly localLocation?: RetiredHandoffLocalLocation }
    | {
        readonly mode: 'ssh';
        readonly sshHost: string;
        readonly sshAgent?: 'allowed' | 'none';
        readonly remoteCommand?: string;
      };
  readonly signal?: AbortSignal;
}

export interface WithMaterializedRetiredHandoffOptions {
  /**
   * Repository root whose gate invocation owns the materialized handoff. Emitted via
   * `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT` so nested unit tests on synthetic
   * temporary Git repositories do not inherit the outer release's handoff.
   */
  readonly repositoryRoot?: string;
}

export type ResolvedDeploymentPredecessorCommit =
  | { readonly commit: string; readonly source: 'live' }
  | {
      readonly commit: string;
      readonly source: 'retired-handoff';
      readonly handoff: RetiredDeploymentHandoff;
    };

function assertHandoffMatchesExpected(
  handoff: RetiredDeploymentHandoff,
  expected: {
    readonly expectedIdentity?: ReleaseObservationIdentity;
    readonly expectedRuntimeRoot?: string;
    readonly expectedSshHost?: string;
  },
): void {
  if (
    expected.expectedIdentity &&
    canonicalJson(handoff.identity) !==
      canonicalJson(ReleaseObservationIdentitySchema.parse(expected.expectedIdentity))
  ) {
    throw new Error(
      `retired-deployment-handoff-identity-mismatch: handoff names ${handoff.identity.projectId}/${handoff.identity.deploymentId}/${handoff.identity.environment}`,
    );
  }
  if (
    expected.expectedRuntimeRoot &&
    path.resolve(handoff.runtimeRoot) !== path.resolve(expected.expectedRuntimeRoot)
  ) {
    throw new Error(
      `retired-deployment-handoff-root-mismatch: handoff names ${handoff.runtimeRoot}, expected ${expected.expectedRuntimeRoot}`,
    );
  }
  if (expected.expectedSshHost) {
    if (handoff.nodeTarget.mode !== 'ssh') {
      throw new Error(
        `retired-deployment-handoff-target-mismatch: expected ssh target ${expected.expectedSshHost}, received ${handoff.nodeTarget.mode}`,
      );
    }
    if (handoff.nodeTarget.sshHost !== expected.expectedSshHost) {
      throw new Error(
        `retired-deployment-handoff-host-mismatch: handoff names ${handoff.nodeTarget.sshHost}, expected ${expected.expectedSshHost}`,
      );
    }
  }
}

/**
 * Read and strictly validate the retired-deployment handoff JSON referenced by
 * `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF`.
 *
 * Returns `null` ONLY when the variable is absent (`undefined`). An empty value, relative path,
 * symlink, world/group-readable file, foreign owner, oversized payload, invalid JSON, or
 * expectation mismatch throws fail-closed.
 */
export async function readRetiredDeploymentHandoff(
  options?: ReadRetiredDeploymentHandoffOptions,
): Promise<RetiredDeploymentHandoff | null> {
  const sourceEnv = options?.env ?? Bun.env;
  if (!Object.hasOwn(sourceEnv, RETIRED_DEPLOYMENT_HANDOFF_ENV)) return null;
  const rawPath = sourceEnv[RETIRED_DEPLOYMENT_HANDOFF_ENV];
  if (rawPath === undefined) return null;
  if (
    options?.repositoryRoot !== undefined &&
    Object.hasOwn(sourceEnv, RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV)
  ) {
    const rawScopedRoot = sourceEnv[RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV];
    if (rawScopedRoot !== undefined) {
      if (rawScopedRoot.trim().length === 0 || !isAbsolutePath(rawScopedRoot)) {
        throw new Error(
          `retired-deployment-handoff-invalid-repository-root: ${RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV} must name an absolute directory path`,
        );
      }
      const [requestedRoot, scopedRoot] = await Promise.all([
        canonicalExistingPath(options.repositoryRoot),
        canonicalExistingPath(rawScopedRoot),
      ]);
      if (requestedRoot !== scopedRoot) return null;
    }
  }
  if (rawPath.trim().length === 0 || !isAbsolutePath(rawPath)) {
    throw new Error(
      `retired-deployment-handoff-invalid-path: ${RETIRED_DEPLOYMENT_HANDOFF_ENV} must name an absolute file path`,
    );
  }
  const fileInfo = await lstat(rawPath);
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw new Error(
      `retired-deployment-handoff-not-regular-file: ${rawPath} must be a regular file`,
    );
  }
  const currentUid = process.getuid?.();
  const rawText = await readBoundedRegularTextNoFollow(rawPath, MAX_HANDOFF_BYTES, {
    requireOwnerOnly: true,
    ...(currentUid !== undefined ? { expectedUid: currentUid } : {}),
  });
  if (rawText === null) {
    throw new Error(`retired-deployment-handoff-missing: ${rawPath}`);
  }
  const parsed = RetiredDeploymentHandoffSchema.parse(JSON.parse(rawText));
  assertHandoffMatchesExpected(parsed, options ?? {});
  return parsed;
}

async function resolveAuthoritativeLocalLocation(
  override?: RetiredHandoffLocalLocation,
): Promise<RetiredHandoffLocalLocation> {
  if (override) return override;
  const profileFile = await resolveHostAppsProfileFile({});
  const profile = await readHostAppsProfile({ profileFile });
  return {
    stateRoot: profile.stateRoot,
    catalogFile: path.join(profile.stateRoot, 'catalog.json'),
    observationStateRoot: nodeObservationStateRootForContext({
      stateRoot: profile.stateRoot,
      profileFile,
    }),
  };
}

async function queryRemoteRetirementState(input: {
  target: { readonly sshHost: string; readonly sshAgent?: 'allowed' | 'none' };
  identity: ReleaseObservationIdentity;
  remoteCommand?: string;
  controlMaster: 'auto' | 'no';
  signal?: AbortSignal;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const remote = await targetSsh({
    ssh: input.remoteCommand ?? 'ssh',
    target: input.target,
    remote: buildRemoteShellCommand([
      'apps',
      'deployment-retirement-state',
      input.identity.projectId,
      input.identity.deploymentId,
      input.identity.environment,
      '--json',
    ]),
    headless: { connectTimeoutSeconds: REMOTE_VERIFY_CONNECT_TIMEOUT_SECONDS },
    controlMaster: input.controlMaster,
  });
  return runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: process.cwd(),
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    ...(input.signal ? { signal: input.signal } : {}),
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
}

function assertNodeStateMatchesHandoff(
  handoff: RetiredDeploymentHandoff,
  state: DeploymentRetirementState,
): void {
  if (state.status !== 'retired') {
    throw new Error(
      `retired-deployment-handoff-not-retired: node reports ${state.status} for ${handoff.identity.projectId}/${handoff.identity.deploymentId}/${handoff.identity.environment}`,
    );
  }
  if (canonicalJson(state.identity) !== canonicalJson(handoff.identity)) {
    throw new Error('retired-deployment-handoff-node-identity-mismatch');
  }
  if (
    state.runtimeRoot === null ||
    path.resolve(state.runtimeRoot) !== path.resolve(handoff.runtimeRoot)
  ) {
    throw new Error(
      `retired-deployment-handoff-node-root-mismatch: node reports ${state.runtimeRoot ?? 'none'}, handoff names ${handoff.runtimeRoot}`,
    );
  }
  if (state.retiredReleaseSha !== handoff.retiredReleaseSha) {
    throw new Error(
      `retired-deployment-handoff-node-sha-mismatch: node reports ${state.retiredReleaseSha ?? 'null'}, handoff names ${handoff.retiredReleaseSha}`,
    );
  }
  if (state.retirement.receiptDigest !== handoff.retirement.receiptDigest) {
    throw new Error(
      `retired-deployment-handoff-node-digest-mismatch: node tombstone digest ${state.retirement.receiptDigest} differs from handoff ${handoff.retirement.receiptDigest}`,
    );
  }
}

/**
 * Re-verify a parsed retired-deployment handoff directly against the target node's authoritative
 * `catalog.json`, `observation/index.json`, `deployment-roots.json`, and retirement tombstone.
 */
export async function verifyRetiredDeploymentHandoff(
  handoff: RetiredDeploymentHandoff,
  options: VerifyRetiredDeploymentHandoffOptions,
): Promise<RetiredDeploymentHandoff> {
  const validated = RetiredDeploymentHandoffSchema.parse(handoff);
  assertHandoffMatchesExpected(validated, options);

  let state: DeploymentRetirementState;
  if (validated.nodeTarget.mode === 'local') {
    const location = await resolveAuthoritativeLocalLocation(options.localLocation);
    state = await readDeploymentRetirementState({
      ...location,
      identity: validated.identity,
    });
  } else {
    const response = await queryRemoteRetirementState({
      target: validated.nodeTarget,
      identity: validated.identity,
      remoteCommand: options.remoteCommand,
      controlMaster: 'no',
      signal: options.signal,
    });
    if (response.exitCode !== 0) {
      throw new Error(
        `retired-deployment-handoff-node-check-failed: exit ${response.exitCode}: ${response.stderr || response.stdout}`,
      );
    }
    state = DeploymentRetirementStateSchema.parse(JSON.parse(response.stdout));
  }
  assertNodeStateMatchesHandoff(validated, state);
  return validated;
}

/**
 * Resolve the predecessor deployment commit for consumer source gates (such as predecessor schema
 * and migration checks).
 *
 * When `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF` is unset, invokes `readLive(signal)` exclusively so
 * live HTTP outages (502/503/timeout) always fail closed. When set, validates the handoff and
 * re-verifies the node's retired state before returning `retiredReleaseSha`.
 */
export async function resolveDeploymentPredecessorCommit(
  options: ResolveDeploymentPredecessorCommitOptions,
): Promise<ResolvedDeploymentPredecessorCommit> {
  const handoff = await readRetiredDeploymentHandoff({
    env: options.env,
    expectedIdentity: options.expectedIdentity,
    expectedRuntimeRoot: options.expectedRuntimeRoot,
    expectedSshHost: options.expectedSshHost,
    ...(options.repositoryRoot !== undefined
      ? { repositoryRoot: options.repositoryRoot }
      : {}),
  });
  if (handoff === null) {
    const timeoutSignal = AbortSignal.timeout(
      options.timeoutMs ?? DEFAULT_PREDECESSOR_TIMEOUT_MS,
    );
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
    const commit = GitShaSchema.parse((await options.readLive(signal)).trim());
    return { commit, source: 'live' };
  }
  const verified =
    options.verifyOnNode === false
      ? handoff
      : await verifyRetiredDeploymentHandoff(handoff, {
          expectedIdentity: options.expectedIdentity,
          expectedRuntimeRoot: options.expectedRuntimeRoot,
          expectedSshHost: options.expectedSshHost,
          signal: options.signal,
          remoteCommand: options.remoteCommand,
          localLocation: options.localLocation,
        });
  return {
    commit: verified.retiredReleaseSha,
    source: 'retired-handoff',
    handoff: verified,
  };
}

/** Fetch a relocated artifact channel manifest through the node's retirement guard. */
export async function fetchRetiredDeploymentArtifactManifest(
  handoff: RetiredDeploymentHandoff,
  input: {
    readonly distributionDir: string;
    readonly relativePath: string;
  },
  options?: {
    readonly signal?: AbortSignal;
    readonly remoteCommand?: string;
    readonly localLocation?: RetiredHandoffLocalLocation;
  },
): Promise<DeploymentRetiredManifestResult> {
  const validated = RetiredDeploymentHandoffSchema.parse(handoff);
  let result: DeploymentRetiredManifestResult;
  if (validated.nodeTarget.mode === 'local') {
    const location = await resolveAuthoritativeLocalLocation(options?.localLocation);
    result = await readRetiredDeploymentArtifactManifest({
      ...location,
      identity: validated.identity,
      distributionDir: input.distributionDir,
      relativePath: input.relativePath,
    });
  } else {
    const remote = await targetSsh({
      ssh: options?.remoteCommand ?? 'ssh',
      target: validated.nodeTarget,
      remote: buildRemoteShellCommand([
        'apps',
        'deployment-retired-manifest',
        validated.identity.projectId,
        validated.identity.deploymentId,
        validated.identity.environment,
        '--distribution-dir',
        input.distributionDir,
        '--relative-path',
        input.relativePath,
        '--json',
      ]),
      headless: { connectTimeoutSeconds: REMOTE_VERIFY_CONNECT_TIMEOUT_SECONDS },
      controlMaster: 'no',
    });
    const response = await runStageCommand({
      command: remote.command,
      args: remote.args,
      cwd: process.cwd(),
      descendants: remote.descendants,
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (response.exitCode !== 0 && response.exitCode !== 1) {
      throw new Error(
        `retired-deployment-manifest-node-check-failed: exit ${response.exitCode}: ${response.stderr || response.stdout}`,
      );
    }
    result = DeploymentRetiredManifestResultSchema.parse(JSON.parse(response.stdout));
  }

  if (result.status !== 'refused') {
    if (canonicalJson(result.identity) !== canonicalJson(validated.identity)) {
      throw new Error('retired-deployment-manifest-identity-mismatch');
    }
    if (path.resolve(result.runtimeRoot) !== path.resolve(validated.runtimeRoot)) {
      throw new Error('retired-deployment-manifest-root-mismatch');
    }
    if (result.retiredReleaseSha !== validated.retiredReleaseSha) {
      throw new Error('retired-deployment-manifest-sha-mismatch');
    }
    if (result.receiptDigest !== validated.retirement.receiptDigest) {
      throw new Error('retired-deployment-manifest-digest-mismatch');
    }
  }
  return result;
}

function buildHandoffFromState(input: {
  state: DeploymentRetirementState;
  expectedIdentity: ReleaseObservationIdentity;
  expectedRuntimeRoot?: string | null;
  nodeTarget: RetiredDeploymentHandoff['nodeTarget'];
}): RetiredDeploymentHandoff | null {
  if (input.state.status !== 'retired') return null;
  if (canonicalJson(input.state.identity) !== canonicalJson(input.expectedIdentity)) {
    return null;
  }
  if (input.state.runtimeRoot === null) {
    return null;
  }
  if (
    input.expectedRuntimeRoot !== undefined &&
    input.expectedRuntimeRoot !== null &&
    path.resolve(input.state.runtimeRoot) !== path.resolve(input.expectedRuntimeRoot)
  ) {
    return null;
  }
  if (input.state.retiredReleaseSha === null) return null;
  return RetiredDeploymentHandoffSchema.parse({
    schema: 'retired-deployment-handoff/v1',
    identity: input.state.identity,
    runtimeRoot: path.resolve(input.state.runtimeRoot),
    retiredRuntimeRoot: input.state.retiredRuntimeRoot,
    retiredReleaseSha: input.state.retiredReleaseSha,
    retirement: input.state.retirement,
    nodeTarget: input.nodeTarget,
  });
}

/**
 * Probe whether a deployment is cleanly retired on the target node and eligible for a verified
 * retired-deployment handoff.
 *
 * Returns `null` when the node has no `apps` CLI, predates `deployment-retirement-state`,
 * or reports `active` / `absent` / `incomplete` so ordinary bootstrap deploys stay unaffected
 * and live outages stay fail-closed. Throws on structured node corruption.
 */
export async function probeRetiredDeploymentHandoff(
  input: ProbeRetiredDeploymentHandoffInput,
): Promise<RetiredDeploymentHandoff | null> {
  if (!input.identity) return null;
  if (input.target.mode === 'local') {
    let location: RetiredHandoffLocalLocation;
    try {
      location = await resolveAuthoritativeLocalLocation(input.target.localLocation);
    } catch {
      // tolerates: unmanaged local machine without an installed host-apps profile issues no retired handoff.
      return null;
    }
    const state = await readDeploymentRetirementState({
      ...location,
      identity: input.identity,
    });
    return buildHandoffFromState({
      state,
      expectedIdentity: input.identity,
      expectedRuntimeRoot: input.runtimeRoot,
      nodeTarget: { mode: 'local' },
    });
  }

  let response: { exitCode: number; stdout: string; stderr: string };
  try {
    response = await queryRemoteRetirementState({
      target: {
        sshHost: input.target.sshHost,
        ...(input.target.sshAgent ? { sshAgent: input.target.sshAgent } : {}),
      },
      identity: input.identity,
      remoteCommand: input.target.remoteCommand,
      controlMaster: 'auto',
      signal: input.signal,
    });
  } catch {
    // tolerates: transient or unavailable probe before prewarm issues no handoff so gates stay fail-closed.
    return null;
  }
  if (response.exitCode !== 0) {
    const parsed = DeploymentRetirementStateSchema.safeParse(
      parseJsonOrNull(response.stdout),
    );
    if (parsed.success && parsed.data.status === 'corrupt') {
      throw new Error(`retired-deployment-handoff-node-corrupt: ${parsed.data.detail}`);
    }
    // tolerates: pre-0.306.0 or unmanaged nodes lacking `apps deployment-retirement-state` issue no handoff.
    return null;
  }
  const state = DeploymentRetirementStateSchema.parse(JSON.parse(response.stdout));
  if (state.status === 'corrupt') {
    throw new Error(`retired-deployment-handoff-node-corrupt: ${state.detail}`);
  }
  return buildHandoffFromState({
    state,
    expectedIdentity: input.identity,
    expectedRuntimeRoot: input.runtimeRoot,
    nodeTarget: {
      mode: 'ssh',
      sshHost: input.target.sshHost,
      ...(input.target.sshAgent ? { sshAgent: input.target.sshAgent } : {}),
    },
  });
}

/**
 * Materialize an optional handoff in a dedicated `0o700` scratch directory outside
 * `DEVKIT_RELEASE_STATE_ROOT` (`0o600` file), hand the exact env patch to `action`, and remove
 * the file immediately in `finally`.
 */
export async function withMaterializedRetiredHandoff<T>(
  handoff: RetiredDeploymentHandoff | null | undefined,
  action: (handoffEnv: Record<string, string | undefined>) => Promise<T>,
  options?: WithMaterializedRetiredHandoffOptions,
): Promise<T> {
  if (!handoff) {
    return action(clearedRetiredHandoffEnvironment());
  }
  const canonicalRepositoryRoot =
    options?.repositoryRoot !== undefined
      ? await canonicalExistingPath(options.repositoryRoot)
      : undefined;
  return withRunScratch({ prefix: 'devkit-retired-handoff' }, async (scratch) => {
    const dir = path.join(scratch.root, 'handoff');
    await mkdirExactMode(dir, { mode: 0o700, recursive: true });
    const file = path.join(dir, 'retired-handoff.json');
    await writeFileAtomic(file, `${JSON.stringify(handoff, null, 2)}\n`, {
      mode: 0o600,
    });
    return action({
      [RETIRED_DEPLOYMENT_HANDOFF_ENV]: file,
      [RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV]: canonicalRepositoryRoot,
    });
  });
}
