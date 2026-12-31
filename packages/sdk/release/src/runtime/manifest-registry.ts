import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  type ActiveRuntimeManifestSet,
  ReadableActiveRuntimeManifestSetSchema,
} from '../contract/active-runtime-manifest.ts';
import {
  ReleaseObservationIdentitySchema,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import type { ReleaseLayout } from '../engine/layout.ts';
import { pathExists } from '../engine/layout.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';

export function activeRuntimeManifestSetPath(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'state/runtime/manifests/active.json');
}

export function runtimeManifestRegistryLockPath(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'state/runtime/manifests/.registry.lock');
}

/**
 * What a registered manifest is, computed over what was written.
 *
 * It used to be computed over the *parsed* manifest, on both sides — so the
 * digest was a function of the schema rather than of the bytes, and every
 * additive `.default()` in the manifest schema retroactively changed the
 * recorded digest of every manifest written before it. Measured on a live node:
 * one added default (`policy.startLimit`) turned three registered deployments
 * into `digest-mismatch`, which the node reports fail-closed and the operator
 * surface renders as `observer-unknown` — the deployments went dark, and the
 * only thing that had changed was a field nobody wrote.
 *
 * Parsing still happens, for validation. It just no longer decides identity.
 * Canonicalised rather than hashed raw, because that is what the recorded
 * digests already are: the artifact is stored indented, so hashing its bytes
 * would invalidate every existing registration instead of preserving it.
 */
export function digestRuntimeManifestSource(source: string): string {
  return canonicalDigest(JSON.parse(source));
}

export async function writeActiveRuntimeManifestSetUnderLock(
  runtimeRoot: string,
  value: ActiveRuntimeManifestSet,
): Promise<void> {
  const target = activeRuntimeManifestSetPath(runtimeRoot);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o640 });
}

/** Serialize every active-registry writer and cleanup consumer on this host. */
export async function withRuntimeManifestRegistryLock<T>(
  runtimeRoot: string,
  action: () => Promise<T>,
): Promise<T> {
  return withKernelFileLock(runtimeManifestRegistryLockPath(runtimeRoot), action);
}

export async function readActiveRuntimeManifestSet(
  runtimeRoot: string,
): Promise<ActiveRuntimeManifestSet> {
  const target = activeRuntimeManifestSetPath(runtimeRoot);
  if (!(await pathExists(target))) {
    return { schema: 'active-runtime-manifest-set/v1', manifests: [], transitions: [] };
  }
  return ReadableActiveRuntimeManifestSetSchema.parse(
    JSON.parse(await readFile(target, 'utf8')),
  );
}

/**
 * The release the registry currently names for this project's deployment.
 *
 * Read before a release activates anything, because it is the only honest
 * baseline for the publication below. `current` is not that baseline: it names
 * the last release that was *activated*, verified or not, and a release that
 * failed verification moves it without ever publishing a manifest. The two then
 * disagree permanently — every retry expects the failed sha, finds the last
 * published one, and refuses, after having already activated production.
 * Measured on one host: a day and a half of a healthy process serving a
 * revision the registry could no longer be told about.
 */
export async function readPublishedRuntimeManifestSha(input: {
  layout: ReleaseLayout;
  project: ReleaseProject;
}): Promise<string | null> {
  const identity = resolveReleaseObservationIdentity(input.project);
  if (!identity) return null;
  const current = await readActiveRuntimeManifestSet(input.layout.runtimeRoot);
  const identityKey = canonicalJson(ReleaseObservationIdentitySchema.parse(identity));
  return (
    current.manifests.find((entry) => canonicalJson(entry.identity) === identityKey)
      ?.releaseSha ?? null
  );
}

interface RuntimeManifestRetentionPins {
  activeReleaseShas: string[];
  rollbackReleaseShas: string[];
  /** Rollback targets the registry names whose release root is gone: nothing left to pin. */
  absentRollbackReleaseShas: string[];
}

const RuntimeManifestRetentionEnvelopeSchema = z
  .object({
    releaseSha: GitShaSchema,
    identity: ReleaseObservationIdentitySchema,
    rollbackIdentity: z.object({ releaseSha: GitShaSchema }).loose().nullable(),
  })
  .loose();

/**
 * Resolve hard pins from exact retained evidence; missing or tampered active
 * evidence fails closed.
 *
 * A rollback target whose root is gone is named, not refused. The pin exists to
 * keep that root from being removed, and once it is removed — cleanup takes a
 * generation no rollback can reach, such as one sealed under the identity a
 * cutover replaced — there is nothing left for it to protect. Refusing on it
 * stopped every later collection on the node: the registry kept naming the
 * removed release, and each run failed before it planned anything.
 */
export async function resolveRuntimeManifestRetentionPins(input: {
  runtimeRoot: string;
  releasesRoot: string;
}): Promise<RuntimeManifestRetentionPins> {
  const registry = await readActiveRuntimeManifestSet(input.runtimeRoot);
  const activeReleaseShas = new Set<string>();
  const rollbackReleaseShas = new Set<string>();
  const absentRollbackReleaseShas = new Set<string>();
  for (const entry of registry.manifests) {
    const releaseRoot = path.join(input.releasesRoot, entry.releaseSha);
    const target = path.join(releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
    if (!(await pathExists(target)))
      throw new Error(`Active runtime manifest artifact is missing: ${entry.releaseSha}`);
    const raw: unknown = JSON.parse(await readFile(target, 'utf8'));
    const manifest = RuntimeManifestRetentionEnvelopeSchema.parse(raw);
    if (
      manifest.releaseSha !== entry.releaseSha ||
      canonicalJson(manifest.identity) !== canonicalJson(entry.identity) ||
      canonicalDigest(raw) !== entry.manifestSha256
    ) {
      throw new Error(`Active runtime manifest artifact is invalid: ${entry.releaseSha}`);
    }
    activeReleaseShas.add(entry.releaseSha);
    const rollbackSha = entry.rollbackReleaseSha ?? manifest.rollbackIdentity?.releaseSha;
    if (!rollbackSha) continue;
    const rollbackMetadata = path.join(input.releasesRoot, rollbackSha, '.release.json');
    if (!(await pathExists(rollbackMetadata))) {
      absentRollbackReleaseShas.add(rollbackSha);
      continue;
    }
    rollbackReleaseShas.add(rollbackSha);
  }
  return {
    activeReleaseShas: [...activeReleaseShas].sort(),
    rollbackReleaseShas: [...rollbackReleaseShas].sort(),
    absentRollbackReleaseShas: [...absentRollbackReleaseShas].sort(),
  };
}
