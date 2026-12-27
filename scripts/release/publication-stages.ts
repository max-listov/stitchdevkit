import { access, constants, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { compareSemanticVersions, SemanticVersionSchema } from 'stitchdevkit/primitives';
import {
  buildLibraryReleaseNotes,
  downloadReleaseAssets,
  type ReleaseContext,
  releaseAnswer,
  releaseOnGithub,
} from 'stitchdevkit/release/library';
import { z } from 'zod';
import { fileSha256 } from '../../packages/sdk/src/file-sha256.ts';
import { RELEASE_KEY_ID } from '../../packages/sdk/src/product-entry.ts';
import {
  openRunProgress,
  type RunProgressSession,
} from '../../packages/sdk/src/run-progress.ts';
import { refusesRealNodeRoot } from '../../packages/sdk/src/run-progress-store.ts';
import { withRunScratch } from '../../packages/sdk/src/run-scratch.ts';
import {
  PUBLIC_RELEASE_REPOSITORY,
  verifyPublicReleaseDirectory,
} from '../publication-guard.ts';
import { INSTALLED_SYSTEMS, installedProgramName } from './installed-program.ts';
import {
  DEV_RESTORE_COMMAND,
  nodeUpdatePlan,
  readNodeHold,
  resolveHostDevkit,
} from './node-hold.ts';
import { trafficSwitchReleaseArtifacts } from './traffic-switch-assets.ts';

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

/** The release notes: validated Keep a Changelog 2.0.0 section, rewritten links, signed assets and full changelog link. */
export async function releaseNotes(input: {
  root: string;
  version: string;
  tag?: string;
  repository?: string;
  assetsDirectory: string;
}): Promise<string> {
  const tag = input.tag ?? `v${input.version}`;
  const repository = input.repository ?? PUBLIC_RELEASE_REPOSITORY;
  const archive = `${PACKAGE_NAME}-${input.version}.tgz`;
  const digest = async (name: string) =>
    await fileSha256(path.join(input.assetsDirectory, name));

  return await buildLibraryReleaseNotes({
    root: input.root,
    changelogPath: CHANGELOG,
    version: input.version,
    tag,
    repository,
    linkBaseDir: 'packages/sdk',
    policy: { requireDate: true },
    signedAssets: async () => ({
      keyId: RELEASE_KEY_ID,
      assets: [
        {
          name: archive,
          sha256: await digest(archive),
          detail: 'the same bytes npm serves',
        },
        {
          name: 'install.sh',
          sha256: await digest('install.sh'),
          detail: 'installs the program of this computer',
        },
        ...(await Promise.all(
          INSTALLED_SYSTEMS.map(async (system) => {
            const name = installedProgramName(input.version, system);
            return {
              name,
              sha256: await digest(name),
              detail: `the installed program for ${system}`,
            };
          }),
        )),
        ...(await Promise.all(
          trafficSwitchReleaseArtifacts(input.version).map(async (artifact) => ({
            name: artifact.name,
            sha256: await digest(artifact.name),
            detail: `the node's traffic switch for ${artifact.platform}-${artifact.cpu}`,
          })),
        )),
        {
          name: 'manifest.json',
          detail: '`stitch-release/1`: every file with its platform, checksum and size',
        },
        {
          name: 'THIRD_PARTY_NOTICES.txt',
        },
        {
          name: 'SHA256SUMS',
        },
        {
          name: 'SHA256SUMS.sig',
          detail: 'detached Ed25519 signature over `SHA256SUMS`',
        },
      ],
      verifyCommand: 'devkit verify --signed-release --release-key <public-key.pem>',
    }),
  });
}

const NodeStatusSchema = z.looseObject({
  installedVersion: z.string().nullable(),
  selfVerification: z.string().nullable().optional(),
});

/** Bounded retries for `node-update` when GitHub `/releases/latest` serves a cached prior tag right after `publish-release`. */
export const DEFAULT_NODE_UPDATE_MAX_ATTEMPTS = 6;
/** Delay between bounded `node-update` retries while waiting for `/releases/latest` propagation. */
export const DEFAULT_NODE_UPDATE_RETRY_DELAY_MS = 5_000;

/** Optional bounded retry settings for `nodeUpdateStage` (injectable `wait` for deterministic tests). */
interface NodeUpdateRetryPolicy {
  maxAttempts?: number;
  delayMs?: number;
  wait?: (delayMs: number) => Promise<void>;
  progressRoot?: string;
}

/** Whether `installed` is a valid semantic version strictly older than `target`. */
function isOlderSemanticVersion(installed: string | null, target: string): boolean {
  if (installed === null) return false;
  if (
    !SemanticVersionSchema.safeParse(installed).success ||
    !SemanticVersionSchema.safeParse(target).success
  ) {
    return false;
  }
  return compareSemanticVersions(installed, target) < 0;
}

/**
 * This node takes the version it published, the way every node does: from the signed release.
 * A working-tree build of this version is restored to the signed release first; any other hold
 * stops the stage with the line the release already said before its first stage (`./node-hold.ts`).
 *
 * When `devkit update` exits 0 and reports a verified strictly older semantic version right after
 * `publish-release` (GitHub `/releases/latest` cache lag), the stage waits and retries within a
 * fixed attempt bound. Non-zero exit codes, failed self-verification, missing or non-semver
 * versions and versions newer than or equal to the target fail closed immediately without retrying.
 */
export async function nodeUpdateStage(
  context: ReleaseContext,
  retry?: NodeUpdateRetryPolicy,
): Promise<void> {
  const maxAttempts = retry?.maxAttempts ?? DEFAULT_NODE_UPDATE_MAX_ATTEMPTS;
  const delayMs = retry?.delayMs ?? DEFAULT_NODE_UPDATE_RETRY_DELAY_MS;
  const wait = retry?.wait ?? ((ms: number) => Bun.sleep(ms));
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(
      `release-node-update-invalid-retry: maxAttempts must be a safe integer >= 1 (got ${maxAttempts})`,
    );
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new RangeError(
      `release-node-update-invalid-retry: delayMs must be a finite number >= 0 (got ${delayMs})`,
    );
  }
  const hostDevkit = await resolveHostDevkit(context.commands);
  if (hostDevkit === null) {
    context.say(
      '✓ node-update: no devkit is installed on this machine, nothing to update',
    );
    return;
  }
  const hold = await readNodeHold(context.commands, hostDevkit);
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
  let waitSession: RunProgressSession | null = null;
  let waitOutcome: 'passed' | 'failed' | 'expired' = 'failed';
  const canOpenWait = retry?.progressRoot !== undefined || !refusesRealNodeRoot();
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const exitCode = await context.commands.terminal([hostDevkit, 'update']);
      if (exitCode !== 0)
        throw new Error(`release-node-update-failed: devkit update exited ${exitCode}`);
      const status = NodeStatusSchema.parse(
        JSON.parse(await releaseAnswer(context, [hostDevkit, 'status', '--json'])),
      );
      if (
        status.installedVersion === context.version &&
        status.selfVerification === 'verified'
      ) {
        if (waitSession !== null) {
          await waitSession.updateSteps([
            {
              name: `GitHub /releases/latest served ${context.version}`,
              wave: 1,
              status: 'passed',
            },
          ]);
        }
        waitOutcome = 'passed';
        context.say(`✓ node-update: this node runs ${context.version}, self-verified`);
        return;
      }
      const canRetry =
        attempt < maxAttempts &&
        status.selfVerification === 'verified' &&
        isOlderSemanticVersion(status.installedVersion, context.version);
      if (!canRetry) {
        if (
          attempt === maxAttempts &&
          status.selfVerification === 'verified' &&
          isOlderSemanticVersion(status.installedVersion, context.version)
        ) {
          waitOutcome = 'expired';
        }
        throw new Error(
          `release-node-update-unconfirmed: this node reports ${status.installedVersion ?? 'no version'} (${status.selfVerification ?? 'unverified'}) after the update to ${context.version}`,
        );
      }
      if (waitSession === null && canOpenWait) {
        const remainingWaitMs = Math.max(
          1_000,
          (maxAttempts - attempt) * delayMs + 60_000,
        );
        waitSession = await openRunProgress({
          kind: 'wait',
          label: `node-update · release ${context.version}`,
          project: PACKAGE_NAME,
          cwd: context.root,
          deadlineAt: new Date(Date.now() + remainingWaitMs),
          steps: Array.from({ length: maxAttempts }, (_, index) => ({
            name: `attempt ${index + 1}/${maxAttempts}`,
            wave: 1,
          })),
          ...(retry?.progressRoot === undefined
            ? {}
            : { progressRoot: retry.progressRoot }),
        });
      }
      if (waitSession !== null) {
        await waitSession.updateSteps(
          Array.from({ length: maxAttempts }, (_, index) => ({
            name: `attempt ${index + 1}/${maxAttempts}`,
            wave: 1,
            status:
              index + 1 < attempt
                ? 'passed'
                : index + 1 === attempt
                  ? 'running'
                  : 'pending',
          })),
        );
      }
      context.say(
        `… node-update: this node still reports ${status.installedVersion} after attempt ${attempt}/${maxAttempts} (waiting ${Math.round(delayMs / 1000)}s for GitHub /releases/latest to serve ${context.version})`,
      );
      await wait(delayMs);
    }
  } finally {
    if (waitSession !== null) {
      await waitSession.finish(waitOutcome);
    }
  }
}
