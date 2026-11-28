import { computeReleaseIdentity } from '../../release/identity.ts';
import { resolveBuildInputFingerprints } from '../build-inputs.ts';
import { createReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import {
  adoptReleaseArtifact,
  releaseHeldByNode,
  verifyReleaseArtifact,
} from '../release-artifact.ts';

/** The receiver proves identity before preparation and again when copying verified bytes. */
export async function verifyPreparedReleaseArtifact(
  options: ReleaseOptions,
  releaseRoot?: string,
): Promise<void> {
  if (!options.releaseArtifact) return;
  const fingerprints = await resolveBuildInputFingerprints(options, {
    allowPendingContent: true,
  });
  const input = {
    artifactRoot: options.releaseArtifact,
    platform: process.platform,
    arch: process.arch,
    runtimeVersion: `bun-${Bun.version}`,
    runsNothing: options.project.processes.length === 0,
    expected: computeReleaseIdentity({
      sha: options.sha,
      buildInputFingerprints: fingerprints,
    }),
    expectedBuildInputFingerprints: fingerprints,
    ...(options.deploymentInstall
      ? { expectedEvidence: options.deploymentInstall.plan.artifact }
      : {}),
    heldRoot: await releaseHeldByNode(
      createReleaseLayout(options).runtimeRoot,
      options.sha,
    ),
  };
  const result = releaseRoot
    ? await adoptReleaseArtifact({ ...input, releaseRoot })
    : await verifyReleaseArtifact(input);
  if (result.status === 'refused') {
    throw new Error(`release-artifact-refused: ${result.reason}: ${result.detail}`);
  }
}
