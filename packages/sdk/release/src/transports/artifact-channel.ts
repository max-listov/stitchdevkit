import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import type { ArtifactIdentity } from '../artifact/artifact-identity-contract.ts';
import type { PortableArtifact } from '../artifact/hermetic-artifact.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { packReleaseArtifact } from '../engine/release-artifact.ts';
import type { ExecutedGateEvidence } from '../plan/gate-execution.ts';

/**
 * What travels: the built bytes, or the source that would rebuild them.
 *
 * The hermetic gate, the artifact identity and the verifier all existed while
 * the wire still carried `source.bundle` — so production built a second time
 * and served bytes no gate had seen. This is the channel that carries the first
 * build instead of describing it.
 *
 * The artifact rides *inside* the same verified transport directory as
 * everything else, under one name, and is covered by the same
 * `checksums.sha256` the launcher checks before it does anything. It is not a
 * second trust root: a byte that moved in transit fails the launcher's own
 * check, and one that moved before it was listed fails the manifest that
 * travelled with it.
 */
export const TRANSPORT_ARTIFACT_DIRECTORY = 'release-artifact';

/*
 * A build-in-place deployment never ships bytes: its artifact is valid only where
 * it was built, and shipping it would move the exact defect one layer along.
 */

type TransportArtifactRefusal = {
  status: 'refused';
  reason: 'artifact-channel-requires-portable-build';
  detail: string;
};

type TransportArtifactStaging =
  | { status: 'staged'; manifest: PortableArtifact; files: readonly string[] }
  | TransportArtifactRefusal;

/**
 * Put the built outputs into the transport directory and name every file they
 * contributed, so the caller can list them in the artifact's own checksums.
 */
export async function stageTransportArtifact(input: {
  project: Pick<ReleaseProject, 'buildMode' | 'deployment'>;
  artifactRoot: string;
  identity: ArtifactIdentity;
  /** The declared inputs behind the identity, carried so a mismatch can be named. */
  buildInputFingerprints?: Readonly<Record<string, string>> | undefined;
  /** Evidence the gates ran on these bytes here; the receiving node runs none. */
  gates: ExecutedGateEvidence;
}): Promise<TransportArtifactStaging> {
  if (resolveBuildMode(input.project) !== 'portable-artifact') {
    return {
      status: 'refused',
      reason: 'artifact-channel-requires-portable-build',
      detail:
        'A build-in-place artifact is valid only on the deployment that built it; shipping it would carry that deployment along with the bytes.',
    };
  }
  const stagingRoot = path.join(input.artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY);
  const manifest = await packReleaseArtifact({
    identity: input.identity,
    artifactRoot: stagingRoot,
    gates: input.gates,
    ...(input.buildInputFingerprints
      ? { buildInputFingerprints: input.buildInputFingerprints }
      : {}),
  });
  return {
    status: 'staged',
    manifest,
    files: await transportArtifactFiles(input.artifactRoot),
  };
}

/** Every staged file, relative to the transport directory, in checksum order. */
export async function transportArtifactFiles(
  artifactRoot: string,
): Promise<readonly string[]> {
  const stagingRoot = path.join(artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY);
  const entries =
    (await orNullWhenAbsent(() =>
      readdir(stagingRoot, { withFileTypes: true, recursive: true }),
    )) ?? [];
  return entries
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) =>
      path.join(
        TRANSPORT_ARTIFACT_DIRECTORY,
        path.relative(stagingRoot, path.join(entry.parentPath, entry.name)),
      ),
    )
    .sort((left, right) => left.localeCompare(right));
}
