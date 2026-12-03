import { access, constants, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256, withRunScratch } from 'stitchdevkit';
import {
  changelogSectionOf,
  downloadReleaseAssets,
  type ReleaseContext,
  releaseAnswer,
  releaseOnGithub,
} from 'stitchdevkit/release/library';
import { z } from 'zod';
import {
  PUBLIC_RELEASE_KEY_ID,
  verifyPublicReleaseDirectory,
} from '../publication-guard.ts';
import { DEV_RESTORE_COMMAND, nodeUpdatePlan, readNodeHold } from './node-hold.ts';

/**
 * The stages of a DevKit release that are DevKit's own, not the publication primitive's: the
 * signed assets are built here and checked under the pinned key, the notes name what was signed,
 * and this node takes the version it published. The primitive runs them from DevKit's
 * declaration (`./devkit.ts`).
 */
export const RELEASE_ASSETS_DIRECTORY = 'dist/public-release/release';
export const PACKAGE_NAME = 'stitchdevkit';
export const NPM_WORKFLOW = 'npm-publish.yml';
const CHANGELOG = 'packages/sdk/CHANGELOG.md';

type VerifyDirectory = (releaseDirectory: string) => Promise<unknown>;

/** The downloaded assets of a release, checked under the pinned key. */
export const verifyUnderPinnedKey = async (releaseDir: string): Promise<void> => {
  await verifyPublicReleaseDirectory({ releaseDir, expectSignature: true });
};

/**
 * The signed public assets of the release. They are built and signed once per tag: when the
 * forge already holds a complete signed set for this tag, that set is taken back instead of
 * building another, because a second build is a second signature over bytes nobody proved equal.
 */
export async function assembleStage(
  context: ReleaseContext,
  input: {
    repository: string;
    /** Where the signing key is: the publisher profile of this machine, through the signer. */
    profile: () => Promise<{ signingKey: string }>;
    readable?: (file: string) => Promise<void>;
    verify?: VerifyDirectory;
  },
): Promise<void> {
  const assetsDirectory = path.join(context.root, RELEASE_ASSETS_DIRECTORY);
  const verify = input.verify ?? verifyUnderPinnedKey;
  const published = await releaseOnGithub(context, input.repository);
  if (published !== null && published.assets.length > 0) {
    const downloaded = await withRunScratch(
      { prefix: 'release-assets' },
      async (scratch) => {
        const directory = path.join(scratch.root, 'release');
        await downloadReleaseAssets(context, { repository: input.repository, directory });
        try {
          await verify(directory);
        } catch {
          // tolerates: a set that does not verify is an upload that stopped half way; a set is built below and replaces the draft.
          return false;
        }
        await rm(assetsDirectory, { recursive: true, force: true });
        await mkdir(path.dirname(assetsDirectory), { recursive: true });
        await releaseAnswer(context, ['cp', '-R', directory, assetsDirectory]);
        return true;
      },
    );
    if (downloaded) {
      context.say(
        `✓ assemble: the signed assets of ${context.tag} already on GitHub are taken back, not rebuilt`,
      );
      return;
    }
  }
  const dirty = await releaseAnswer(context, ['git', 'status', '--porcelain']);
  if (dirty !== '')
    throw new Error(
      'release-tree-dirty: the signed assets are built from the release commit, and the tree has changed since it',
    );
  const { signingKey } = await input.profile();
  try {
    await (input.readable ?? ((file: string) => access(file, constants.R_OK)))(
      signingKey,
    );
  } catch {
    throw new Error(
      `release-signing-key-unreadable: ${signingKey} cannot be read by this account; run the release as the account that holds the release signing key`,
    );
  }
  const steps: readonly (readonly [string, ...string[]])[] = [
    ['bun', 'scripts/publication-guard.ts', '--assemble', '--sign', signingKey],
    ['bun', 'scripts/publication-guard.ts', '--verify', RELEASE_ASSETS_DIRECTORY],
  ];
  for (const argv of steps) {
    const exitCode = await context.commands.terminal(argv);
    if (exitCode !== 0)
      throw new Error(
        `release-assets-refused: ${argv.slice(0, 3).join(' ')} exited ${exitCode}`,
      );
  }
  context.say(`✓ assemble: the signed release assets are in ${RELEASE_ASSETS_DIRECTORY}`);
}

/** The release notes: what changed, then the signed assets with the digests a reader can check. */
export async function releaseNotes(input: {
  root: string;
  version: string;
  assetsDirectory: string;
}): Promise<string> {
  const section = changelogSectionOf(
    await readFile(path.join(input.root, CHANGELOG), 'utf8'),
    input.version,
  );
  if (section === null)
    throw new Error(
      `release-notes-missing: ${CHANGELOG} has no notes for ${input.version}`,
    );
  const digest = async (name: string) =>
    await fileSha256(path.join(input.assetsDirectory, name));
  const archive = `${PACKAGE_NAME}-${input.version}.tgz`;
  return [
    `## StitchDevKit ${input.version}`,
    '',
    section.notes,
    '',
    `### Signed Assets (\`keyId: ${PUBLIC_RELEASE_KEY_ID}\`)`,
    '',
    `- \`${archive}\` (SHA-256 \`${await digest(archive)}\`), the same bytes npm serves`,
    `- \`install.sh\` (SHA-256 \`${await digest('install.sh')}\`)`,
    '- `manifest.json` (`stitch-release-manifest/v1`)',
    '- `THIRD_PARTY_NOTICES.txt`',
    '- `SHA256SUMS` + `SHA256SUMS.sig`',
    '',
  ].join('\n');
}

const NodeStatusSchema = z.looseObject({
  installedVersion: z.string().nullable(),
  selfVerification: z.string().nullable().optional(),
});

/**
 * This node takes the version it published, the way every node does: from the signed release.
 * A working-tree build of this version is restored to the signed release first; any other hold
 * stops the stage with the line the release already said before its first stage (`./node-hold.ts`).
 */
export async function nodeUpdateStage(context: ReleaseContext): Promise<void> {
  const hold = await readNodeHold(context.commands);
  if (hold === null) {
    context.say(
      '✓ node-update: no devkit is installed on this machine, nothing to update',
    );
    return;
  }
  const plan = nodeUpdatePlan(hold, context.version);
  if (plan.action === 'stop') throw new Error(plan.line);
  if (plan.action === 'restore-then-update') {
    context.say(plan.line);
    const restored = await context.commands.terminal(DEV_RESTORE_COMMAND);
    if (restored !== 0)
      throw new Error(
        `release-node-dev-restore-failed: ${DEV_RESTORE_COMMAND.join(' ')} exited ${restored}`,
      );
  }
  const exitCode = await context.commands.terminal(['devkit', 'update']);
  if (exitCode !== 0)
    throw new Error(`release-node-update-failed: devkit update exited ${exitCode}`);
  const status = NodeStatusSchema.parse(
    JSON.parse(await releaseAnswer(context, ['devkit', 'status', '--json'])),
  );
  if (
    status.installedVersion !== context.version ||
    status.selfVerification !== 'verified'
  )
    throw new Error(
      `release-node-update-unconfirmed: this node reports ${status.installedVersion ?? 'no version'} (${status.selfVerification ?? 'unverified'}) after the update to ${context.version}`,
    );
  context.say(`✓ node-update: this node runs ${context.version}, self-verified`);
}
