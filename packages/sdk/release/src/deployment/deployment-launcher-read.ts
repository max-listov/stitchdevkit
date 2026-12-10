import path from 'node:path';
import { z } from 'zod';
import {
  BoundedFileReadError,
  readBoundedRegularFile,
} from '../../../src/bounded-file.ts';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { launcherEvidenceRoot } from '../artifact/launcher-evidence.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';

/** The bytes a launcher's observer answers (32 KiB); past them the answer is refused, never cut. */
export const LAUNCHER_OBSERVATION_MAX_BYTES = 32_768;

/**
 * `deployment-launcher-read/v1`: what the launcher of one invocation says of itself, answered by
 * the node (`apps deployment-launcher`) from the observer the release left beside it. The
 * observation is the observer's own document, which the release that staged it reads; the node
 * says only whether it answered.
 */
export const DeploymentLauncherReadSchema = z.strictObject({
  schema: z.literal('deployment-launcher-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  invocationId: z.string().min(1),
  outcome: z.enum(['observed', 'unavailable', 'oversized']),
  observation: z.unknown(),
});
export type DeploymentLauncherRead = z.infer<typeof DeploymentLauncherReadSchema>;

/** The digests the release staged beside its observer: a few lines, one per staged file. */
const STAGED_CHECKSUMS_MAX_BYTES = 65_536;

/**
 * Whether the observer the release staged is the one it staged: every file `checksums.sha256` names
 * is inside the root and has its digest.
 */
async function stagedObserverIntact(root: string): Promise<boolean> {
  let listed: string;
  try {
    listed = await readBoundedRegularFile(
      path.join(root, 'checksums.sha256'),
      STAGED_CHECKSUMS_MAX_BYTES,
    );
  } catch (error) {
    if (isMissing(error) || error instanceof BoundedFileReadError) return false;
    throw error;
  }
  const entries = listed
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => /^([0-9a-f]{64}) {2}(.+)$/.exec(line));
  if (entries.length === 0) return false;
  const parsed: Array<{ digest: string; file: string }> = [];
  for (const entry of entries) {
    const [, digest, name] = entry ?? [];
    if (digest === undefined || name === undefined) return false;
    const file = path.resolve(root, name);
    if (!file.startsWith(`${root}${path.sep}`)) return false;
    parsed.push({ digest, file });
  }
  const verdicts = await Promise.all(
    parsed.map(async ({ digest, file }) => {
      const actual = await fileSha256(file).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      return actual === digest;
    }),
  );
  return verdicts.every(Boolean);
}

/** The node's half of `apps deployment-launcher`: run the staged observer under the deployment root. */
export async function readDeploymentLauncher(input: {
  deploymentRoot: string;
  invocationId: string;
  sha: string;
  progressFrom: number;
  timeoutMs: number;
}): Promise<Pick<DeploymentLauncherRead, 'outcome' | 'observation'>> {
  const root = launcherEvidenceRoot(input.deploymentRoot, input.invocationId);
  if (!(await stagedObserverIntact(root)))
    return { outcome: 'unavailable', observation: null };
  try {
    const result = await runFiniteCommand({
      argv: [
        'bun',
        'observer.js',
        'observe',
        input.invocationId,
        input.sha,
        String(input.progressFrom),
      ],
      cwd: root,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: LAUNCHER_OBSERVATION_MAX_BYTES } },
      timeoutMs: input.timeoutMs,
    });
    if (result.exitCode !== 0) return { outcome: 'unavailable', observation: null };
    return {
      outcome: 'observed',
      observation: JSON.parse(commandText(result, 'stdout', { trim: false })),
    };
  } catch (error) {
    if (overranCommandBound(error, 'timeout'))
      return { outcome: 'unavailable', observation: null };
    if (overranCommandBound(error, 'output-budget'))
      return { outcome: 'oversized', observation: null };
    throw error;
  }
}
