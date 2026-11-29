import path from 'node:path';
import { z } from 'zod';
import { type CommandOutcome, commandText, runFiniteCommand } from './command.ts';
import { restoreDevkitArchive } from './devkit-restore.ts';
import { verifyInstalledRelease } from './installed-release.ts';
import { parseJsonOrNull } from './json-text.ts';
import { type ReleaseBinding, resolveReleaseBinding } from './signed-release-record.ts';

/**
 * The release of a consumer's own repository that holds the DevKit archives its hosted checks
 * install from. One fixed tag: a hosted machine asks for the archive by the name its receipt
 * carries, so a release per version would add a tag to the consumer's history for nothing.
 */
export const HOSTED_ARCHIVE_RELEASE = 'stitchdevkit-archive';

const METADATA_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 300_000;
const OUTPUT_BYTES = 1_048_576;

const RepositorySchema = z.object({
  nameWithOwner: z.string().regex(/^[^/\s]+\/[^/\s]+$/u),
  visibility: z.string(),
});
const ReleaseAssetsSchema = z.object({
  assets: z.array(
    z.object({ name: z.string(), digest: z.string().nullable().optional() }),
  ),
});

export interface HostedArchiveOutcome {
  /** `current`: the release already held these bytes under this name, and nothing was sent. */
  status: 'published' | 'current';
  repository: string;
  release: string;
  asset: string;
  version: string;
  sha256: string;
}

type Gh = (
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

function ghIn(executable: string, cwd: string): Gh {
  return async (args, timeoutMs) => {
    const outcome: CommandOutcome = await runFiniteCommand({
      argv: [executable, ...args],
      cwd,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      timeoutMs,
      output: { capture: { maxBytes: OUTPUT_BYTES } },
    });
    return {
      exitCode: outcome.exitCode,
      stdout: commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
      stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
    };
  };
}

async function required(
  gh: Gh,
  args: readonly string[],
  refusal: string,
  timeoutMs = METADATA_TIMEOUT_MS,
): Promise<string> {
  const outcome = await gh(args, timeoutMs);
  if (outcome.exitCode !== 0)
    throw new Error(`${refusal}: gh ${args.slice(0, 2).join(' ')}: ${outcome.stderr}`);
  return outcome.stdout;
}

/**
 * Put the archive a consumer's receipt names into a release of the consumer's own repository,
 * where a hosted machine of that repository reads it with the token its run is given.
 *
 * A hosted machine has no origin and no approved key, so the archive reaches it from the one
 * place it can already read: its own repository. The bytes sent are the ones this machine has
 * just verified: the receipt's record against the approved key, a revocation in the origin, the
 * archive against the digest the record signs. The hosted machine holds the bytes to the same
 * digest from the receipt it checked out, so an asset that is absent or different stops its
 * install; no other release is ever taken in its place.
 *
 * The archive is not public: a repository anyone can read is refused.
 */
export async function publishHostedArchive(input: {
  root: string;
  /** `owner/name`; the repository of the checkout when absent. */
  repository?: string;
  binding?: Partial<ReleaseBinding>;
  gh?: string;
}): Promise<HostedArchiveOutcome> {
  const root = path.resolve(input.root);
  const binding = await resolveReleaseBinding(input.binding ?? {});
  const restored = await restoreDevkitArchive({ root, binding });
  if (restored.status === 'not-applicable')
    throw new Error(
      'hosted-archive-receipt-absent: this checkout has no schema 6 receipt, so it names no archive',
    );
  const installed = await verifyInstalledRelease({ root, ...binding });
  if (installed.source !== 'origin-suite')
    throw new Error(
      'hosted-archive-receipt-absent: hosted archive publication applies only to origin-suite receipts',
    );
  const gh = ghIn(input.gh ?? 'gh', root);
  const repository = RepositorySchema.safeParse(
    parseJsonOrNull(
      await required(
        gh,
        [
          'repo',
          'view',
          ...(input.repository ? [input.repository] : []),
          '--json',
          'nameWithOwner,visibility',
        ],
        'hosted-archive-repository-unreadable',
      ),
    ),
  );
  if (!repository.success)
    throw new Error('hosted-archive-repository-unreadable: gh named no repository');
  const { nameWithOwner, visibility } = repository.data;
  if (visibility.toUpperCase() !== 'PRIVATE')
    throw new Error(
      `hosted-archive-repository-not-private: ${nameWithOwner} is ${visibility.toLowerCase()}, and the archive is not published to readers outside the project`,
    );
  const asset = path.basename(installed.archivePath);
  const outcome: HostedArchiveOutcome = {
    status: 'published',
    repository: nameWithOwner,
    release: HOSTED_ARCHIVE_RELEASE,
    asset,
    version: installed.version,
    sha256: installed.archiveSha256,
  };
  const held = await gh(
    ['api', `repos/${nameWithOwner}/releases/tags/${HOSTED_ARCHIVE_RELEASE}`],
    METADATA_TIMEOUT_MS,
  );
  if (held.exitCode === 0) {
    const release = ReleaseAssetsSchema.safeParse(parseJsonOrNull(held.stdout));
    if (!release.success)
      throw new Error('hosted-archive-release-unreadable: gh answered no release');
    const present = release.data.assets.find((entry) => entry.name === asset);
    if (present?.digest === `sha256:${installed.archiveSha256}`)
      return { ...outcome, status: 'current' };
  } else {
    if (!/\b404\b|not found/iu.test(`${held.stdout}\n${held.stderr}`))
      throw new Error(`hosted-archive-release-unreadable: ${held.stderr}`);
    await required(
      gh,
      [
        'release',
        'create',
        HOSTED_ARCHIVE_RELEASE,
        '--repo',
        nameWithOwner,
        '--title',
        'StitchDevKit archives',
        '--notes',
        'The DevKit archives the receipts of this repository name, for its hosted checks. Written by `devkit hosted-archive`; each archive is verified against its receipt where it is installed.',
        '--latest=false',
      ],
      'hosted-archive-release-refused',
    );
  }
  await required(
    gh,
    [
      'release',
      'upload',
      HOSTED_ARCHIVE_RELEASE,
      installed.archivePath,
      '--repo',
      nameWithOwner,
      '--clobber',
    ],
    'hosted-archive-upload-refused',
    UPLOAD_TIMEOUT_MS,
  );
  return outcome;
}
