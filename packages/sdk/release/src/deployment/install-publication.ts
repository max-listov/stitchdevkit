import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { computeArtifactIdentity } from '../artifact/hermetic-artifact.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { assertPublishedOutputTrees } from '../engine/product-release.ts';
import { verifyReleaseArtifact } from '../engine/release-artifact.ts';
import { builtOutputsOf } from '../engine/stages/prepare-candidate.ts';
import { assertArtifactGatesCoverPlan } from '../engine/stages/prepare-transport-evidence.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import {
  assertInstallPublicationUnitCompatible,
  type ProductArtifact,
  type ProductPublication,
  type ProductReleaseDeclaration,
} from '../product/product-release-contract.ts';
import { readProductReleaseRegistryState } from '../product/product-release-registry.ts';
import { compareProductVersions } from '../product/product-version.ts';

export async function selectInstallPublication(input: {
  declaration: ProductReleaseDeclaration;
  version?: string | undefined;
}) {
  const { declaration, version } = input;
  const registry = await readProductReleaseRegistryState(declaration.registryFile);
  if (registry.status === 'unknown') throw new Error(registry.reason);
  const isUnverified = (unitId: string, candidateVersion: string) =>
    registry.unverifiedTargets.some(
      (entry) =>
        entry.unitId === unitId &&
        entry.version === candidateVersion &&
        entry.target === declaration.target,
    );
  const versions = registry.publications.filter(
    ({ release }) => release.unit.id === declaration.unit.id,
  );
  const publication = version
    ? versions.find(({ release }) => release.version === version)
    : versions
        .filter(({ release }) => !isUnverified(release.unit.id, release.version))
        .sort((left, right) =>
          compareProductVersions(
            right.release.version,
            left.release.version,
            declaration.unit.versionStrategy,
          ),
        )[0];
  if (!publication) throw new Error('deployment-install-publication-missing');
  if (isUnverified(publication.release.unit.id, publication.release.version))
    throw new Error('deployment-install-publication-unverified');
  assertInstallPublicationUnitCompatible(publication.release.unit, declaration.unit);
  const artifact = publication.artifacts.find(
    (entry) => entry.target === declaration.target,
  );
  if (!artifact) throw new Error('deployment-install-publication-target-missing');
  if (
    artifact.platform.os !== process.platform ||
    artifact.platform.arch !== process.arch ||
    artifact.platform.runtime !== `bun@${Bun.version}`
  )
    throw new Error('deployment-install-publication-platform-mismatch');

  return { publication, artifact };
}

/** File hashes and gate evidence prove delivery. The registry independently proves publication. */
export async function verifyInstallArtifact(input: {
  artifactRoot: string;
  publication: ProductPublication;
  artifact: ProductArtifact;
  project: ReleaseProject;
  plan: ComponentReleasePlan;
}) {
  if (!(await lstatOrNull(input.artifactRoot))?.isDirectory())
    throw new Error('deployment-install-artifact-root-not-a-directory');
  const expected = input.publication.release.identity;
  const verdict = await verifyReleaseArtifact({
    artifactRoot: input.artifactRoot,
    expected,
    platform: process.platform,
    arch: process.arch,
    runtimeVersion: `bun-${Bun.version}`,
    runsNothing: input.project.processes.length === 0,
    // Refuse ambiguous names on every filesystem without probing it by writing a file.
    caseInsensitive: async () => true,
  });
  if (verdict.status === 'refused')
    throw new Error(`${verdict.reason}: ${verdict.detail}`);
  const { identity, contentDigest, files } = verdict.manifest;
  if (
    canonicalJson(identity) !==
    canonicalJson(computeArtifactIdentity({ ...identity, release: expected }))
  )
    throw new Error('deployment-install-artifact-identity-mismatch');
  assertArtifactGatesCoverPlan(input.plan.gates, verdict.receipt.gates);

  const outputs = builtOutputsOf(input.plan);
  if (
    files.some(
      ({ path: file }) =>
        !outputs.some((output) => file === output || file.startsWith(`${output}/`)),
    )
  )
    throw new Error('deployment-install-artifact-contains-unplanned-outputs');
  if (
    canonicalJson(outputs) !== canonicalJson(Object.keys(input.artifact.outputs).sort())
  )
    throw new Error('deployment-install-artifact-does-not-match-published-outputs');
  await assertPublishedOutputTrees({
    root: input.artifactRoot,
    project: input.project,
    sha: expected.sha,
    artifact: input.artifact,
  });
  return {
    target: input.artifact.target,
    identity,
    contentDigest,
    gateReceiptDigest: canonicalDigest(verdict.receipt),
  };
}
