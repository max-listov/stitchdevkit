import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalDigest,
  canonicalJson,
  lstatOrNull,
  readDirentsOrEmpty,
} from '../../../src/index.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import {
  deployLockFile,
  getActiveReleaseSha,
  PREWARM_MARKER_NAME,
  type ReleaseLayout,
  releaseRunnersRoot,
} from '../engine/layout.ts';
import { readReleaseMetadata } from '../engine/metadata.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { ReleaseLifecycleReceiptSchema } from '../engine/outcome-schema.ts';
import { assertPreparedInstallation } from '../engine/product-release.ts';
import { assertCanonicalRuntimeRoot } from '../engine/runtime-root-canonical.ts';
import { assertInterruptedCandidateCanBeReplaced } from '../engine/stages/sync.ts';
import { readHostAppsCatalog } from '../host-apps/catalog.ts';
import {
  assertNodeIdentityOrigin,
  readNodeIdentity,
} from '../host-apps/node-identity.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { productPublicationTargetDigest } from '../product/product-release-contract.ts';
import { readProductionRuntimeManifestSource } from '../runtime/manifest.ts';
import {
  activeRuntimeManifestSetPath,
  digestRuntimeManifestSource,
  readActiveRuntimeManifestSet,
} from '../runtime/manifest-registry.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import type { DeploymentInstallPlan, InstalledRelease } from './install-contract.ts';
import { readDeploymentReservations } from './reservation-registry.ts';
import { decideInstallationPort } from './reservations.ts';
import {
  describeDeploymentRootConflict,
  inspectDeploymentRoot,
  readDeploymentRootRegistry,
} from './roots.ts';

export function withInstallLock<T>(
  runtimeRoot: string,
  waitSeconds: number,
  action: () => Promise<T>,
) {
  return withKernelFileLock(
    deployLockFile(runtimeRoot),
    action,
    undefined,
    waitSeconds * 1_000,
    { trace: false, preserveExisting: true },
  );
}

export async function readInstallTarget(input: {
  project: ReleaseProject;
  deployment: ReleaseObservationIdentity;
  nodeId: string;
}) {
  const { profileFile } = hostAppsPlatformPaths({});
  const profile = await readHostAppsProfile({ profileFile });
  const { stateRoot } = profile;
  const node = await readNodeIdentity(stateRoot);
  if (node.status !== 'installed')
    throw new Error('deployment-install-node-identity-unavailable');
  if (node.identity.nodeId !== input.nodeId || profile.nodeId !== input.nodeId)
    throw new Error('deployment-install-node-mismatch');
  await assertNodeIdentityOrigin(node.identity);

  const registry = await readDeploymentRootRegistry(stateRoot);
  const assignment = inspectDeploymentRoot({
    registry,
    identity: input.deployment,
    declaredRoot: input.project.runtimeRoot,
  });
  if (assignment.status !== 'assigned')
    throw new Error(describeDeploymentRootConflict(assignment));
  const { runtimeRoot } = assignment;
  if (
    input.project.runtimeRoot &&
    path.resolve(input.project.runtimeRoot) !== runtimeRoot
  )
    throw new Error('deployment-install-declared-root-conflicts-with-registry');
  await assertCanonicalRuntimeRoot(runtimeRoot);
  const root = await lstatOrNull(runtimeRoot);
  if (root && !root.isDirectory())
    throw new Error('deployment-install-root-is-not-a-directory');

  return { profileFile, profile, node: node.identity, runtimeRoot };
}

export async function assertInstallLayout(layout: ReleaseLayout): Promise<void> {
  const directories = new Set<string>();
  for (const leaf of [
    layout.releaseRoot,
    layout.attemptsRoot,
    layout.invocationsRoot,
    layout.runtimeStateRoot,
    layout.gcIntentsRoot,
    layout.gcReceiptsRoot,
    layout.gcTrashRoot,
    path.dirname(layout.attemptReportPath),
    path.dirname(layout.bootstrapSeedMarkerPath),
    path.dirname(layout.lifecycleReceiptPath),
    path.dirname(layout.rehearsalReceiptPath),
    path.dirname(activeRuntimeManifestSetPath(layout.runtimeRoot)),
    path.join(releaseRunnersRoot(layout.runtimeRoot), path.basename(layout.releaseRoot)),
    ...layout.projectStateDirectories.map((directory) =>
      path.join(layout.stateRoot, directory),
    ),
  ]) {
    for (
      let directory = leaf;
      directory !== layout.runtimeRoot && !directories.has(directory);
      directory = path.dirname(directory)
    ) {
      directories.add(directory);
    }
  }
  for (const directory of [...directories].sort()) {
    const status = await lstatOrNull(directory);
    if (status && !status.isDirectory())
      throw new Error(`deployment-install-directory-conflict: ${directory}`);
  }
}

export async function assertInstallPortClaims(
  stateRoot: string,
  plan: DeploymentInstallPlan,
): Promise<void> {
  const registry = await readDeploymentReservations(stateRoot);
  for (const [variable, port] of Object.entries(plan.actions.ports)) {
    if (port === null) continue;
    const { outcome } = decideInstallationPort(
      {
        identity: plan.deployment,
        variable,
        port,
      },
      registry,
    );
    if (outcome.status === 'refused')
      throw new Error(`deployment-install-port-conflict: ${outcome.detail}`);
  }
}

async function assertInstallCandidate(
  options: ReleaseOptions,
  layout: ReleaseLayout,
): Promise<void> {
  const entries = await readDirentsOrEmpty(layout.releasesRoot);
  if (entries.some((entry) => entry.name !== options.sha))
    throw new Error('deployment-install-releases-root-occupied');
  if (await lstatOrNull(path.join(layout.releaseRoot, PREWARM_MARKER_NAME)))
    throw new Error('deployment-install-prewarmed-candidate-conflict');
  const metadata = await lstatOrNull(layout.metadataPath);
  if (metadata) {
    if (!metadata.isFile())
      throw new Error('deployment-install-prepared-candidate-conflict');
    await assertPreparedInstallation(options, await readReleaseMetadata(layout));
    return;
  }
  if (entries.length > 0) await assertInterruptedCandidateCanBeReplaced(layout);
}

/** Two observation identities name one deployment; a project that declares none names none. */
export function sameDeployment(
  left: ReleaseObservationIdentity | null,
  right: ReleaseObservationIdentity | null,
) {
  return canonicalJson(left) === canonicalJson(right);
}

/** The accepted manifest, the catalog and the verified receipt must all name the serving bytes. */
export async function readInstalledDeployment(input: {
  layout: ReleaseLayout;
  plan: DeploymentInstallPlan;
  options: ReleaseOptions;
}): Promise<InstalledRelease | null> {
  const { layout, plan } = input;
  const stateRoot = input.options.nodeStateRoot;
  if (!stateRoot) throw new Error('deployment-install-catalog-unavailable');
  await assertInstallLayout(layout);
  const [catalog, registry, currentSha] = await Promise.all([
    readHostAppsCatalog(path.join(stateRoot, 'catalog.json')),
    readActiveRuntimeManifestSet(layout.runtimeRoot),
    getActiveReleaseSha(layout),
  ]);
  const row = catalog.deployments.find((entry) =>
    sameDeployment(entry.identity, plan.deployment),
  );
  const foreign = catalog.deployments.some(
    (entry) =>
      path.resolve(entry.runtimeRoot) === layout.runtimeRoot &&
      !sameDeployment(entry.identity, plan.deployment),
  );
  if (foreign || registry.transitions.length > 0 || registry.manifests.length > 1)
    throw new Error('deployment-install-target-occupied');
  if (!currentSha && !row && registry.manifests.length === 0) {
    await assertInstallCandidate(input.options, layout);
    return null;
  }
  if (
    currentSha !== plan.release.sha ||
    row?.releaseSha !== currentSha ||
    row.runtimeRoot !== layout.runtimeRoot
  )
    throw new Error('deployment-install-target-occupied');

  await assertCanonicalRuntimeRoot(layout.releaseRoot);
  if (!(await lstatOrNull(layout.releaseRoot))?.isDirectory())
    throw new Error('deployment-install-current-release-unavailable');
  const raw = await readProductionRuntimeManifestSource(layout);
  const accepted = registry.manifests[0];
  if (
    !raw ||
    !accepted ||
    !sameDeployment(accepted.identity, plan.deployment) ||
    accepted.releaseSha !== currentSha ||
    accepted.manifestSha256 !== digestRuntimeManifestSource(raw)
  )
    throw new Error('deployment-install-manifest-not-accepted');
  const manifest = ProductionRuntimeManifestSchema.parse(JSON.parse(raw));
  const receipt = ReleaseLifecycleReceiptSchema.parse(
    JSON.parse(await readFile(layout.lifecycleReceiptPath, 'utf8')),
  );
  if (
    manifest.releaseSha !== currentSha ||
    !sameDeployment(manifest.identity, plan.deployment) ||
    !manifest.productRelease ||
    productPublicationTargetDigest(manifest.productRelease, plan.artifact.target) !==
      plan.release.publicationDigest ||
    receipt.sha !== currentSha ||
    !receipt.invocationId ||
    !receipt.observation ||
    !sameDeployment(receipt.observation, plan.deployment) ||
    receipt.runtimePublication?.status !== 'published' ||
    canonicalDigest(receipt.plan) !== canonicalDigest(plan.actions.releasePlan) ||
    receipt.gateEvidence.mode !== 'artifact-receipt' ||
    receipt.gateEvidence.artifactDigest !== plan.artifact.identity.digest ||
    receipt.gateEvidence.contentDigest !== plan.artifact.contentDigest
  )
    throw new Error('deployment-install-serving-evidence-mismatch');
  const metadata = await readReleaseMetadata(layout);
  await assertPreparedInstallation(input.options, metadata);
  if (canonicalJson(receipt.gateEvidence) !== canonicalJson(metadata.gateEvidence))
    throw new Error('deployment-install-serving-gate-evidence-mismatch');

  return {
    version: plan.release.version,
    sha: currentSha,
    artifactDigest: receipt.gateEvidence.artifactDigest,
    contentDigest: receipt.gateEvidence.contentDigest,
    invocationId: receipt.invocationId,
    catalogRevision: catalog.revision,
  };
}
