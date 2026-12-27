import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { isStrictlyInside } from '../artifact/project-containment.ts';
import { MAX_ARTIFACT_MANIFEST_BYTES } from '../artifact-channel/manifest.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import {
  assertNoSymlinkSegments,
  BoundedFileSizeExceededError,
  readBoundedRegularTextNoFollow,
  readDeploymentRetirementState,
} from './retirement-state.ts';
import { formatDeploymentIdentity } from './root-safety.ts';

const SAFE_MANIFEST_RELATIVE_PATH =
  /^(?:manifest\.json|channels\/([A-Za-z0-9][A-Za-z0-9._-]*)\/manifest\.json)$/;
const CHANNEL_URL_MANIFEST_SUFFIX =
  /\/channels\/([A-Za-z0-9][A-Za-z0-9._-]*)\/manifest\.json$/;

const DeploymentRetiredManifestRefusalReasonSchema = z.enum([
  'deployment-not-retired',
  'manifest-path-invalid',
  'distribution-dir-outside-runtime-root',
  'distribution-dir-missing',
  'manifest-path-symlink',
  'manifest-too-large',
  'manifest-still-at-previous-root',
  'previous-root-unknown',
  'previous-root-missing-without-data-removal',
  'runtime-root-not-canonical',
]);
type DeploymentRetiredManifestRefusalReason = z.infer<
  typeof DeploymentRetiredManifestRefusalReasonSchema
>;

export const DeploymentRetiredManifestResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('deployment-retired-manifest/v1'),
    status: z.literal('found'),
    identity: ReleaseObservationIdentitySchema,
    runtimeRoot: AbsolutePathSchema,
    retiredRuntimeRoot: AbsolutePathSchema.nullable(),
    retiredReleaseSha: GitShaSchema.nullable(),
    receiptDigest: Sha256HexSchema,
    manifestPath: AbsolutePathSchema,
    manifestText: z.string(),
  }),
  z.strictObject({
    schema: z.literal('deployment-retired-manifest/v1'),
    status: z.literal('absent'),
    identity: ReleaseObservationIdentitySchema,
    runtimeRoot: AbsolutePathSchema,
    retiredRuntimeRoot: AbsolutePathSchema.nullable(),
    retiredReleaseSha: GitShaSchema.nullable(),
    receiptDigest: Sha256HexSchema,
  }),
  z.strictObject({
    schema: z.literal('deployment-retired-manifest/v1'),
    status: z.literal('refused'),
    identity: ReleaseObservationIdentitySchema,
    reason: DeploymentRetiredManifestRefusalReasonSchema,
    detail: z.string().min(1),
  }),
]);
export type DeploymentRetiredManifestResult = z.infer<
  typeof DeploymentRetiredManifestResultSchema
>;

function refused(
  identity: ReleaseObservationIdentity,
  reason: DeploymentRetiredManifestRefusalReason,
  detail: string,
): DeploymentRetiredManifestResult {
  return DeploymentRetiredManifestResultSchema.parse({
    schema: 'deployment-retired-manifest/v1',
    status: 'refused',
    identity,
    reason,
    detail,
  });
}

/** Validate a relative manifest path accepted by `apps deployment-retired-manifest`. */
function parseSafeManifestRelativePath(relativePath: string): string[] | null {
  const match = SAFE_MANIFEST_RELATIVE_PATH.exec(relativePath);
  if (!match) return null;
  const channel = match[1];
  if (channel !== undefined && (channel === '.' || channel === '..')) return null;
  return relativePath.split('/');
}

/** Derive the safe distribution-directory relative path of a channel's `manifestUrl`. */
export function deriveArtifactManifestRelativePath(manifestUrl: string): string {
  const pathname = new URL(manifestUrl).pathname;
  const channelMatch = CHANNEL_URL_MANIFEST_SUFFIX.exec(pathname);
  if (channelMatch?.[1]) {
    const channel = channelMatch[1];
    if (channel !== '.' && channel !== '..') {
      return `channels/${channel}/manifest.json`;
    }
  }
  if (pathname.endsWith('/manifest.json')) {
    return 'manifest.json';
  }
  throw new Error(
    `Cannot map manifestUrl ${manifestUrl} to a safe manifest path under distributionDir`,
  );
}

async function inspectDirectoryNoSymlink(
  directoryPath: string,
): Promise<'directory' | 'missing' | 'symlink' | 'not-directory'> {
  try {
    const info = await lstat(directoryPath);
    if (info.isSymbolicLink()) return 'symlink';
    if (!info.isDirectory()) return 'not-directory';
    return 'directory';
  } catch (error) {
    if (isMissing(error)) return 'missing';
    throw error;
  }
}

async function checkPreviousRootManifest(input: {
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
  retiredRuntimeRoot: string | null;
  dataRemoved: boolean;
  distRelativeSegments: readonly string[];
  manifestSegments: readonly string[];
  missingPath: string;
}): Promise<DeploymentRetiredManifestResult | null> {
  if (input.dataRemoved) return null;
  if (input.retiredRuntimeRoot === null) {
    return refused(
      input.identity,
      'previous-root-unknown',
      `Relocated manifest ${input.missingPath} is absent and retirement tombstone does not record retiredRuntimeRoot; cannot prove channel was empty`,
    );
  }
  const previousRoot = path.resolve(input.retiredRuntimeRoot);
  if (previousRoot === path.resolve(input.runtimeRoot)) return null;
  const previousRootState = await inspectDirectoryNoSymlink(previousRoot);
  if (previousRootState === 'missing') {
    return refused(
      input.identity,
      'previous-root-missing-without-data-removal',
      `Relocated manifest ${input.missingPath} is absent and previous runtime root ${previousRoot} no longer exists while dataRemoved is false`,
    );
  }
  if (previousRootState !== 'directory') {
    return refused(
      input.identity,
      'manifest-path-symlink',
      `Previous runtime root ${previousRoot} is not a regular directory`,
    );
  }
  const previousManifestSegments = [
    ...input.distRelativeSegments,
    ...input.manifestSegments,
  ];
  let presence: 'present' | 'missing';
  try {
    presence = await assertNoSymlinkSegments(previousRoot, previousManifestSegments);
  } catch (error) {
    return refused(
      input.identity,
      'manifest-path-symlink',
      error instanceof Error ? error.message : String(error),
    );
  }
  if (presence === 'present') {
    const oldPath = path.join(previousRoot, ...previousManifestSegments);
    return refused(
      input.identity,
      'manifest-still-at-previous-root',
      `Relocated manifest ${input.missingPath} is absent while previous runtime root still holds ${oldPath}; copy distributionDir before deploying`,
    );
  }
  return null;
}

/**
 * Read a relocated artifact channel `manifest.json` from disk ONLY when the deployment is
 * authoritatively proven retired (not active in `catalog.json` or live observation) and the
 * requested path stays strictly inside `state.runtimeRoot` without symlinks.
 */
export async function readRetiredDeploymentArtifactManifest(input: {
  stateRoot: string;
  catalogFile: string;
  observationStateRoot?: string | undefined;
  identity: ReleaseObservationIdentity;
  distributionDir: string;
  relativePath: string;
}): Promise<DeploymentRetiredManifestResult> {
  const identity = ReleaseObservationIdentitySchema.parse(input.identity);
  const manifestSegments = parseSafeManifestRelativePath(input.relativePath);
  if (manifestSegments === null) {
    return refused(
      identity,
      'manifest-path-invalid',
      `Invalid artifact manifest relative path: ${input.relativePath}`,
    );
  }

  const state = await readDeploymentRetirementState({
    stateRoot: input.stateRoot,
    catalogFile: input.catalogFile,
    observationStateRoot: input.observationStateRoot,
    identity,
  });
  if (state.status !== 'retired' || state.runtimeRoot === null) {
    return refused(
      identity,
      'deployment-not-retired',
      `${formatDeploymentIdentity(identity)} is ${state.status} (runtimeRoot: ${state.status === 'active' || state.status === 'retired' || state.status === 'absent' ? (state.runtimeRoot ?? 'none') : 'none'}); offline manifest read requires a cleanly retired deployment`,
    );
  }

  const runtimeRoot = path.resolve(state.runtimeRoot);
  const distributionDir = path.resolve(input.distributionDir);
  if (!isStrictlyInside(runtimeRoot, distributionDir)) {
    return refused(
      identity,
      'distribution-dir-outside-runtime-root',
      `distributionDir ${distributionDir} must lie strictly inside runtimeRoot ${runtimeRoot}`,
    );
  }
  const distRelativeSegments = path
    .relative(runtimeRoot, distributionDir)
    .split(path.sep);
  const allSegments = [...distRelativeSegments, ...manifestSegments];
  const manifestPath = path.join(runtimeRoot, ...allSegments);

  const rootKind = await inspectDirectoryNoSymlink(runtimeRoot);
  if (rootKind === 'symlink' || rootKind === 'not-directory') {
    return refused(
      identity,
      'runtime-root-not-canonical',
      `runtimeRoot ${runtimeRoot} is not a regular directory`,
    );
  }
  if (rootKind === 'missing') {
    const previousRefusal = await checkPreviousRootManifest({
      identity,
      runtimeRoot,
      retiredRuntimeRoot: state.retiredRuntimeRoot,
      dataRemoved: state.retirement.dataRemoved,
      distRelativeSegments,
      manifestSegments,
      missingPath: manifestPath,
    });
    if (previousRefusal) return previousRefusal;
    if (state.retirement.dataRemoved) {
      return DeploymentRetiredManifestResultSchema.parse({
        schema: 'deployment-retired-manifest/v1',
        status: 'absent',
        identity,
        runtimeRoot,
        retiredRuntimeRoot: state.retiredRuntimeRoot,
        retiredReleaseSha: state.retiredReleaseSha,
        receiptDigest: state.retirement.receiptDigest,
      });
    }
    return refused(
      identity,
      'distribution-dir-missing',
      `Relocated distributionDir ${distributionDir} does not exist while dataRemoved is false`,
    );
  }

  const canonicalRoot = await realpath(runtimeRoot);
  if (canonicalRoot !== runtimeRoot) {
    return refused(
      identity,
      'runtime-root-not-canonical',
      `runtimeRoot ${runtimeRoot} resolves to ${canonicalRoot}`,
    );
  }

  let distPresence: 'present' | 'missing';
  try {
    distPresence = await assertNoSymlinkSegments(runtimeRoot, distRelativeSegments);
  } catch (error) {
    return refused(
      identity,
      'manifest-path-symlink',
      error instanceof Error ? error.message : String(error),
    );
  }
  if (distPresence === 'missing') {
    const previousRefusal = await checkPreviousRootManifest({
      identity,
      runtimeRoot,
      retiredRuntimeRoot: state.retiredRuntimeRoot,
      dataRemoved: state.retirement.dataRemoved,
      distRelativeSegments,
      manifestSegments,
      missingPath: manifestPath,
    });
    if (previousRefusal) return previousRefusal;
    if (state.retirement.dataRemoved) {
      return DeploymentRetiredManifestResultSchema.parse({
        schema: 'deployment-retired-manifest/v1',
        status: 'absent',
        identity,
        runtimeRoot,
        retiredRuntimeRoot: state.retiredRuntimeRoot,
        retiredReleaseSha: state.retiredReleaseSha,
        receiptDigest: state.retirement.receiptDigest,
      });
    }
    return refused(
      identity,
      'distribution-dir-missing',
      `Relocated distributionDir ${distributionDir} does not exist while dataRemoved is false`,
    );
  }

  let manifestPresence: 'present' | 'missing';
  try {
    manifestPresence = await assertNoSymlinkSegments(runtimeRoot, allSegments);
  } catch (error) {
    return refused(
      identity,
      'manifest-path-symlink',
      error instanceof Error ? error.message : String(error),
    );
  }
  if (manifestPresence === 'missing') {
    const previousRefusal = await checkPreviousRootManifest({
      identity,
      runtimeRoot,
      retiredRuntimeRoot: state.retiredRuntimeRoot,
      dataRemoved: state.retirement.dataRemoved,
      distRelativeSegments,
      manifestSegments,
      missingPath: manifestPath,
    });
    if (previousRefusal) return previousRefusal;
    return DeploymentRetiredManifestResultSchema.parse({
      schema: 'deployment-retired-manifest/v1',
      status: 'absent',
      identity,
      runtimeRoot,
      retiredRuntimeRoot: state.retiredRuntimeRoot,
      retiredReleaseSha: state.retiredReleaseSha,
      receiptDigest: state.retirement.receiptDigest,
    });
  }

  let manifestText: string | null;
  try {
    manifestText = await readBoundedRegularTextNoFollow(
      manifestPath,
      MAX_ARTIFACT_MANIFEST_BYTES,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof BoundedFileSizeExceededError) {
      return refused(identity, 'manifest-too-large', detail);
    }
    return refused(identity, 'manifest-path-symlink', detail);
  }
  if (manifestText === null) {
    const previousRefusal = await checkPreviousRootManifest({
      identity,
      runtimeRoot,
      retiredRuntimeRoot: state.retiredRuntimeRoot,
      dataRemoved: state.retirement.dataRemoved,
      distRelativeSegments,
      manifestSegments,
      missingPath: manifestPath,
    });
    if (previousRefusal) return previousRefusal;
    return DeploymentRetiredManifestResultSchema.parse({
      schema: 'deployment-retired-manifest/v1',
      status: 'absent',
      identity,
      runtimeRoot,
      retiredRuntimeRoot: state.retiredRuntimeRoot,
      retiredReleaseSha: state.retiredReleaseSha,
      receiptDigest: state.retirement.receiptDigest,
    });
  }

  return DeploymentRetiredManifestResultSchema.parse({
    schema: 'deployment-retired-manifest/v1',
    status: 'found',
    identity,
    runtimeRoot,
    retiredRuntimeRoot: state.retiredRuntimeRoot,
    retiredReleaseSha: state.retiredReleaseSha,
    receiptDigest: state.retirement.receiptDigest,
    manifestPath,
    manifestText,
  });
}

export function describeDeploymentRetiredManifest(
  result: DeploymentRetiredManifestResult,
): string {
  const who = formatDeploymentIdentity(result.identity);
  if (result.status === 'refused') {
    return `refused: ${who} (${result.reason}) — ${result.detail}`;
  }
  if (result.status === 'absent') {
    return `${who} · retired manifest absent under ${result.runtimeRoot}`;
  }
  return `${who} · retired manifest found at ${result.manifestPath} (${result.manifestText.length} bytes)`;
}
