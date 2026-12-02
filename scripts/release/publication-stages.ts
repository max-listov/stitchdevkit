import {
  access,
  constants,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileSha256, withRunScratch } from 'stitchdevkit';
import { verifyTrustedNpmPackages } from 'stitchdevkit/release/npm';
import { z } from 'zod';
import { changelogSectionOf } from '../../packages/sdk/release/src/product/product-changelog.ts';
import {
  parseWorkflowRunId,
  watchWorkflowRun,
} from '../../packages/sdk/release/src/transports/actions.ts';
import {
  PUBLIC_RELEASE_KEY_ID,
  verifyPublicReleaseDirectory,
} from '../publication-guard.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';
import { requireReleasePublisherProfile } from './publisher.ts';

/**
 * The stages of a DevKit release that happen outside the checkout. The signed assets become a
 * DRAFT GitHub Release, npm publishes the archive among them, both are checked from the outside,
 * and only then is the release made public: nodes update from the latest public release, so a
 * public release is a rollout, and it must not begin before npm serves the same bytes.
 */
export const RELEASE_ASSETS_DIRECTORY = 'dist/public-release/release';
export const PACKAGE_NAME = 'stitchdevkit';
export const NPM_WORKFLOW = 'npm-publish.yml';
const CHANGELOG = 'packages/sdk/CHANGELOG.md';
/** npm showed 0.297.0 twelve minutes after its publish step ended; the wait covers that twice. */
export const NPM_VISIBILITY_TIMEOUT_MS = 30 * 60_000;

const ReleaseSchema = z.looseObject({
  tag_name: z.string(),
  draft: z.boolean(),
  assets: z.array(z.looseObject({ name: z.string(), digest: z.string().nullable() })),
});
export type PublishedRelease = {
  isDraft: boolean;
  assets: { name: string; digest: string | null }[];
};

/**
 * The GitHub Release of the tag as the forge holds it, or `null` when there is none. Read from the
 * list of releases, which names drafts too, so «there is none» is an empty answer and never a
 * sentence of the tool to recognise; a forge that does not answer is a failure, not an absence.
 */
export async function releaseOnGithub(
  context: ReleaseContext,
  repository: string,
): Promise<PublishedRelease | null> {
  const listed = await context.commands.capture([
    'gh',
    'api',
    `repos/${repository}/releases?per_page=100`,
  ]);
  if (listed.exitCode !== 0)
    throw new Error(
      `release-github-unreadable: the releases of ${repository} could not be read (gh api exited ${listed.exitCode}): ${listed.stderr}`,
    );
  const found = z
    .array(ReleaseSchema)
    .parse(JSON.parse(listed.stdout))
    .find((release) => release.tag_name === context.tag);
  return found === undefined
    ? null
    : {
        isDraft: found.draft,
        assets: found.assets.map(({ name, digest }) => ({ name, digest })),
      };
}

/** The digest of every asset in a directory, in GitHub's `sha256:<hex>` form. */
async function digestsOf(directory: string): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  for (const name of (await readdir(directory)).sort())
    digests.set(name, `sha256:${await fileSha256(path.join(directory, name))}`);
  return digests;
}

function sameAssets(local: Map<string, string>, published: PublishedRelease): boolean {
  return (
    published.assets.length === local.size &&
    published.assets.every((asset) => local.get(asset.name) === asset.digest)
  );
}

type VerifyDirectory = (releaseDirectory: string) => Promise<unknown>;
const verifyUnderPinnedKey: VerifyDirectory = (releaseDir) =>
  verifyPublicReleaseDirectory({ releaseDir, expectSignature: true });

/**
 * The signed public assets of the release. They are built and signed once per tag: when the
 * forge already holds a complete signed set for this tag, that set is taken back instead of
 * building another, because a second build is a second signature over bytes nobody proved equal.
 */
export async function assembleStage(
  context: ReleaseContext,
  input: {
    repository: string;
    profile?: () => Promise<{ signingKey: string }>;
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
        await releaseAnswer(
          context,
          [
            'gh',
            'release',
            'download',
            context.tag,
            '--repo',
            input.repository,
            '--dir',
            directory,
          ],
          { timeoutMs: 600_000 },
        );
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
  const { signingKey } = await (input.profile ?? requireReleasePublisherProfile)();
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

/**
 * The signed assets as a DRAFT GitHub Release of the pushed tag. A release that already holds
 * exactly these bytes is left alone. A draft that holds anything else is an upload that stopped
 * half way and is replaced whole; a PUBLIC release that differs is never touched.
 */
export async function githubReleaseStage(
  context: ReleaseContext,
  input: { repository: string },
): Promise<void> {
  const { tag } = context;
  const { repository } = input;
  const assetsDirectory = path.join(context.root, RELEASE_ASSETS_DIRECTORY);
  const local = await digestsOf(assetsDirectory);
  const published = await releaseOnGithub(context, repository);
  if (published !== null) {
    if (sameAssets(local, published)) {
      context.say(
        `✓ github-release: ${tag} holds these ${local.size} assets${published.isDraft ? ' as a draft' : ''}`,
      );
      return;
    }
    if (!published.isDraft)
      throw new Error(
        `release-assets-diverged: the public release ${tag} holds assets that differ from the ones in ${RELEASE_ASSETS_DIRECTORY}; a public release is never rewritten, release a new version`,
      );
    await releaseAnswer(context, [
      'gh',
      'release',
      'delete',
      tag,
      '--repo',
      repository,
      '--yes',
    ]);
    context.say(`→ github-release: the half-uploaded draft of ${tag} is replaced`);
  }
  await withRunScratch({ prefix: 'release-notes' }, async (scratch) => {
    const notesFile = path.join(scratch.root, 'notes.md');
    await writeFile(
      notesFile,
      await releaseNotes({
        root: context.root,
        version: context.version,
        assetsDirectory,
      }),
    );
    await releaseAnswer(
      context,
      [
        'gh',
        'release',
        'create',
        tag,
        '--repo',
        repository,
        '--draft',
        '--verify-tag',
        '--title',
        tag,
        '--notes-file',
        notesFile,
        ...[...local.keys()].map((name) => path.join(assetsDirectory, name)),
      ],
      { timeoutMs: 600_000 },
    );
  });
  context.say(`✓ github-release: ${tag} holds these ${local.size} assets as a draft`);
}

export type RegistryHasVersion = (name: string, version: string) => Promise<boolean>;

const registryHasVersion: RegistryHasVersion = async (name, version) => {
  const response = await fetch(`https://registry.npmjs.org/${name}/${version}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return false;
  if (!response.ok)
    throw new Error(
      `release-npm-unreadable: the registry answered ${response.status} for ${name}@${version}`,
    );
  return true;
};

/**
 * npm publishes from GitHub Actions, where the trusted publisher lives. The workflow runs on the
 * tag's own ref, so the provenance names the tag, and it publishes the signed archive of the
 * draft release rather than packing its own. The run is the one this dispatch created: its id is
 * read from the dispatch, not guessed from a list.
 */
export async function npmStage(
  context: ReleaseContext,
  input: {
    repository: string;
    published?: RegistryHasVersion;
    watch?: (runId: number) => Promise<void>;
  },
): Promise<void> {
  const { tag } = context;
  if (await (input.published ?? registryHasVersion)(PACKAGE_NAME, context.version)) {
    context.say(`✓ npm: ${PACKAGE_NAME}@${context.version} is already in the registry`);
    return;
  }
  const runId = parseWorkflowRunId(
    await releaseAnswer(context, [
      'gh',
      'workflow',
      'run',
      NPM_WORKFLOW,
      '--repo',
      input.repository,
      '--ref',
      tag,
      '--field',
      `tag=${tag}`,
    ]),
  );
  context.say(`→ npm: ${NPM_WORKFLOW} run ${runId} on ${tag}`);
  await (input.watch ?? ((id) => watchWorkflowRun({ runId: id, cwd: context.root })))(
    runId,
  );
  context.say(
    `✓ npm: ${NPM_WORKFLOW} run ${runId} published ${PACKAGE_NAME}@${context.version}`,
  );
}

/**
 * The release as an outsider gets it: the assets downloaded from GitHub verify under the pinned
 * key, and npm serves the archive among them with a provenance bound to the tag and its commit.
 */
export async function verifyStage(
  context: ReleaseContext,
  input: {
    repository: string;
    verify?: VerifyDirectory;
    verifyNpm?: typeof verifyTrustedNpmPackages;
  },
): Promise<void> {
  const { tag } = context;
  const sha = await releaseAnswer(context, [
    'git',
    'rev-parse',
    `refs/tags/${tag}^{commit}`,
  ]);
  await withRunScratch({ prefix: 'release-verify' }, async (scratch) => {
    const releaseDirectory = path.join(scratch.root, 'release');
    await releaseAnswer(
      context,
      [
        'gh',
        'release',
        'download',
        tag,
        '--repo',
        input.repository,
        '--dir',
        releaseDirectory,
      ],
      { timeoutMs: 600_000 },
    );
    await (input.verify ?? verifyUnderPinnedKey)(releaseDirectory);
    context.say(`✓ verify: the assets of ${tag} on GitHub verify under the pinned key`);
    const archivePath = path.join(
      releaseDirectory,
      `${PACKAGE_NAME}-${context.version}.tgz`,
    );
    const [verified] = await (input.verifyNpm ?? verifyTrustedNpmPackages)({
      packages: [
        {
          name: PACKAGE_NAME,
          version: context.version,
          archivePath,
          bytes: (await stat(archivePath)).size,
          sha256: await fileSha256(archivePath),
        },
      ],
      source: {
        repository: input.repository,
        tag,
        sha,
        workflowPath: `.github/workflows/${NPM_WORKFLOW}`,
      },
      waitForVisibility: true,
      visibilityTimeoutMs: NPM_VISIBILITY_TIMEOUT_MS,
    });
    if (verified === undefined)
      throw new Error('release-npm-unverified: the npm verification returned no record');
    context.say(
      `✓ verify: npm serves the signed archive (${verified.integrity}) with provenance from ${verified.workflowRef} at ${verified.sha.slice(0, 12)}`,
    );
  });
}

/** The verified draft becomes the public release: from here nodes take the version. */
export async function publishReleaseStage(
  context: ReleaseContext,
  input: { repository: string },
): Promise<void> {
  const published = await releaseOnGithub(context, input.repository);
  if (published === null)
    throw new Error(
      `release-draft-missing: ${context.tag} has no GitHub Release to make public; run the release again`,
    );
  if (!published.isDraft) {
    context.say(`✓ publish-release: ${context.tag} is already public`);
    return;
  }
  await releaseAnswer(context, [
    'gh',
    'release',
    'edit',
    context.tag,
    '--repo',
    input.repository,
    '--draft=false',
    '--latest',
  ]);
  context.say(`✓ publish-release: ${context.tag} is public`);
}

const NodeStatusSchema = z.looseObject({
  installedVersion: z.string().nullable(),
  selfVerification: z.string().nullable().optional(),
});

/** This node takes the version it published, the way every node does: from the signed release. */
export async function nodeUpdateStage(context: ReleaseContext): Promise<void> {
  const located = await context.commands.capture(['sh', '-c', 'command -v devkit']);
  if (located.exitCode !== 0) {
    context.say(
      '✓ node-update: no devkit is installed on this machine, nothing to update',
    );
    return;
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
