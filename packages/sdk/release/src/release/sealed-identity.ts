import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import type { HostAppsCatalog } from '../host-apps/contract.ts';

/*
 * Only the identity is read. The rest of an old release's manifest may be an
 * older shape, and the question asked here does not depend on it.
 */
const SealedIdentitySchema = z.object({ identity: ReleaseObservationIdentitySchema });

/**
 * The identity a retained release was sealed under, read from the release itself.
 *
 * An identity cutover renames a deployment; it cannot rename what its earlier
 * releases were built as. Their manifests, process names and operator bindings
 * are sealed bytes in their release roots, and activating one would bring the
 * old names back. So the release's own manifest is the fact a rollback is judged
 * by, not a catalog row that could be rewritten to look compatible.
 *
 * `null` means there is no readable manifest to judge by: the root is gone or
 * predates the manifest. Absence is not evidence of a different identity.
 */
export async function readSealedReleaseIdentity(
  releaseRoot: string,
): Promise<ReleaseObservationIdentity | null> {
  const source = await readFile(
    path.join(releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
    'utf8',
  ).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  return source === null ? null : parseSealedReleaseIdentity(source);
}

/** The same reading for manifest text fetched from elsewhere, such as over SSH. */
export function parseSealedReleaseIdentity(
  source: string,
): ReleaseObservationIdentity | null {
  const parsed = SealedIdentitySchema.safeParse(parseJsonOrNull(source));
  return parsed.success ? parsed.data.identity : null;
}

export function sameReleaseIdentity(
  left: ReleaseObservationIdentity,
  right: ReleaseObservationIdentity,
): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

/**
 * Why a rollback to this release is refused, or `null` when it is not.
 *
 * Judged against the release serving now, because that is the deployment's
 * identity as the node runs it. Either side unknown refuses nothing: absence of
 * a manifest is not evidence of another identity.
 */
export function rollbackIdentityRefusal(input: {
  targetSha: string;
  target: ReleaseObservationIdentity | null;
  serving: ReleaseObservationIdentity | null;
}): string | null {
  const { target, serving } = input;
  if (!target || !serving || sameReleaseIdentity(target, serving)) return null;
  return (
    `rollback-target-identity-differs: ${input.targetSha} was released as ` +
    `${target.projectId}/${target.deploymentId}/${target.environment}, and this deployment is ` +
    `${serving.projectId}/${serving.deploymentId}/${serving.environment}. ` +
    'A release from before an identity cutover cannot be rolled back to.'
  );
}

export interface ReleaseOfAnotherIdentity {
  deployment: ReleaseObservationIdentity;
  releaseSha: string;
  identity: ReleaseObservationIdentity;
}

/**
 * Retained releases a deployment cannot roll back to, because they were sealed
 * under another identity — the releases from before an identity cutover.
 *
 * The catalog mark is used when a row carries one; otherwise the release root
 * answers. That second path is what makes a node cut over before the mark
 * existed report the same thing as one cut over after it.
 */
export async function releasesOfAnotherIdentity(
  catalog: HostAppsCatalog,
): Promise<ReleaseOfAnotherIdentity[]> {
  const found: ReleaseOfAnotherIdentity[] = [];
  for (const deployment of catalog.deployments) {
    for (const release of deployment.releases) {
      const identity =
        release.identity ??
        (await readSealedReleaseIdentity(
          path.join(deployment.runtimeRoot, 'releases', release.releaseSha),
        ));
      if (identity && !sameReleaseIdentity(identity, deployment.identity)) {
        found.push({
          deployment: deployment.identity,
          releaseSha: release.releaseSha,
          identity,
        });
      }
    }
  }
  return found;
}
