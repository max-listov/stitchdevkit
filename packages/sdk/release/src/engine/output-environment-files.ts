import { resolveBuildMode } from '../build/build-mode.ts';
import {
  type OutputEnvironmentFile,
  type OutputEnvironmentFileMap,
  OutputEnvironmentFileMapSchema,
  readEnvironmentFileState,
} from '../build/environment-file-state.ts';
import { createReleaseLayout, type ReleaseLayout } from './layout.ts';
import { readReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { builtOutputsOf } from './stages/prepare-candidate.ts';

/**
 * Whether the builds of this candidate run beside the link to the deployment's environment file.
 * A build in place gets the link before its install and builds, and a build such as `next build`
 * writes what it reads from it into its bytes. A portable artifact never gets the link, and bytes
 * delivered from elsewhere were built where the file is not.
 */
function buildSeesEnvironmentFile(options: ReleaseOptions): boolean {
  return (
    !options.releaseArtifact && resolveBuildMode(options.project) !== 'portable-artifact'
  );
}

/** The environment file the builds of this candidate see now: its digest, or `not-linked`. */
export async function buildEnvironmentFileOf(
  options: ReleaseOptions,
  layout: Pick<ReleaseLayout, 'environmentFile'>,
): Promise<OutputEnvironmentFile> {
  return buildSeesEnvironmentFile(options)
    ? await readEnvironmentFileState(layout.environmentFile)
    : 'not-linked';
}

/**
 * Refuses a build whose environment file changed while it ran: its outputs may hold either
 * version, and the record would name one of them. Only the path is said, never a value.
 */
export async function assertBuildEnvironmentFileUnchanged(
  options: ReleaseOptions,
  layout: Pick<ReleaseLayout, 'environmentFile'>,
  before: OutputEnvironmentFile,
): Promise<void> {
  if ((await buildEnvironmentFileOf(options, layout)) !== before)
    throw new Error(
      `The environment file ${layout.environmentFile} changed while the candidate was built; its outputs may hold either version. Release again`,
    );
}

/**
 * The environment file every output of the candidate was built with, as the release records it.
 *
 * An output this candidate builds saw `built`. An output it reuses keeps the record of the release
 * it is reused from, because its bytes are that build's; a reused output the serving release has
 * no record for is left out, and a later plan reads the gap as unknown rather than as unchanged.
 */
export async function recordOutputEnvironmentFiles(input: {
  options: ReleaseOptions;
  previousSha: string | null;
  built: OutputEnvironmentFile;
}): Promise<OutputEnvironmentFileMap> {
  const { options, previousSha, built } = input;
  const builtOutputs = options.plan
    ? builtOutputsOf(options.plan)
    : [...new Set(options.project.processes.flatMap((process) => process.outputs))];
  const reusedOutputs = options.plan?.reusedOutputs ?? [];
  const recorded: OutputEnvironmentFileMap = {};
  if (reusedOutputs.length > 0 && previousSha !== null) {
    const previous = (
      await readReleaseMetadata(createReleaseLayout({ ...options, sha: previousSha }))
    ).outputEnvironmentFiles;
    for (const output of reusedOutputs) {
      const state = previous?.[output];
      if (state !== undefined) recorded[output] = state;
    }
  }
  for (const output of builtOutputs) recorded[output] = built;
  return OutputEnvironmentFileMapSchema.parse(
    Object.fromEntries(
      Object.entries(recorded).sort(([left], [right]) => left.localeCompare(right)),
    ),
  );
}
