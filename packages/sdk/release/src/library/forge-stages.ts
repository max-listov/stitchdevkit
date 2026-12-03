import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { fileSha256, withRunScratch } from '../../../src/index.ts';
import { verifyTrustedNpmPackages } from '../npm/verify.ts';
import { parseWorkflowRunId, watchWorkflowRun } from '../transports/workflow-run.ts';
import { candidateBranch } from './candidate.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';
import type {
  LibraryArchiveSource,
  LibraryNpmTrigger,
  ResolvedLibraryPackage,
  VerifyAssets,
} from './contract.ts';
import { requireGreenWorkflowRun, workflowRunOf } from './proofs.ts';

/**
 * The stages of a library release that happen outside the checkout, each once per tag: the draft
 * GitHub Release of the assets the node built, npm's publication, the check from the outside, and
 * the opening of the draft. A draft the `publish-release` stage opens becomes public only after
 * `verify`, so a rollout from the latest public release does not begin before npm serves the same
 * bytes. A release the workflow opens, or creates public after npm, is public before `verify` runs.
 */

/** npm showed 0.297.0 twelve minutes after its publish step ended; the wait covers that twice. */
export const NPM_VISIBILITY_TIMEOUT_MS = 30 * 60_000;

const GITHUB_RELEASES_PER_PAGE = 100;
const GITHUB_RELEASES_MAX_PAGES = 100;

const ReleaseSchema = z.looseObject({
  id: z.number().int().positive().optional(),
  tag_name: z.string(),
  draft: z.boolean(),
  assets: z.array(z.looseObject({ name: z.string(), digest: z.string().nullable() })),
});
export type PublishedRelease = {
  isDraft: boolean;
  assets: { name: string; digest: string | null }[];
};

/**
 * The GitHub Release of the tag as the forge holds it, or `null` when there is none. Read by
 * paginating the list of releases (which names drafts too), stopping as soon as the tag is found
 * and returning `null` only after a complete scan; a forge error, malformed payload, non-advancing
 * page or exceeded page cap throws `release-github-unreadable`.
 */
export async function releaseOnGithub(
  context: ReleaseContext,
  repository: string,
): Promise<PublishedRelease | null> {
  const seenKeys = new Set<string>();
  for (let page = 1; page <= GITHUB_RELEASES_MAX_PAGES; page += 1) {
    const listed = await context.commands.capture([
      'gh',
      'api',
      `repos/${repository}/releases?per_page=${GITHUB_RELEASES_PER_PAGE}&page=${page}`,
    ]);
    if (listed.exitCode !== 0)
      throw new Error(
        `release-github-unreadable: the releases of ${repository} could not be read on page ${page} (gh api exited ${listed.exitCode}): ${listed.stderr}`,
      );
    let raw: unknown;
    try {
      raw = JSON.parse(listed.stdout);
    } catch (cause) {
      throw new Error(
        `release-github-unreadable: the releases of ${repository} returned invalid JSON on page ${page}`,
        { cause },
      );
    }
    const parsed = z.array(ReleaseSchema).safeParse(raw);
    if (!parsed.success)
      throw new Error(
        `release-github-unreadable: the releases of ${repository} returned an invalid payload on page ${page}: ${parsed.error.message}`,
      );
    const items = parsed.data;
    if (items.length === 0) return null;
    let added = 0;
    for (const release of items) {
      const key =
        release.id !== undefined
          ? `id:${release.id}`
          : `tag:${release.tag_name}:${release.draft}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        added += 1;
      }
      if (release.tag_name === context.tag) {
        return {
          isDraft: release.draft,
          assets: release.assets.map(({ name, digest }) => ({ name, digest })),
        };
      }
    }
    if (added === 0)
      throw new Error(
        `release-github-unreadable: the releases of ${repository} did not advance on page ${page}`,
      );
    if (items.length < GITHUB_RELEASES_PER_PAGE) return null;
  }
  throw new Error(
    `release-github-unreadable: the releases of ${repository} exceeded ${GITHUB_RELEASES_MAX_PAGES} pages without completing`,
  );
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

/**
 * The assets the node built for the tag as a draft GitHub Release. A release that already holds
 * exactly these bytes is left alone. A draft that holds anything else is an upload that stopped half
 * way and is replaced whole; a PUBLIC release that differs is never touched.
 */
export async function githubReleaseStage(
  context: ReleaseContext,
  input: {
    repository: string;
    /** The assets of the tag, relative to the checkout. */
    directory: string;
    notes: () => Promise<string>;
  },
): Promise<void> {
  const { tag } = context;
  const { repository } = input;
  const assetsDirectory = path.join(context.root, input.directory);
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
        `release-assets-diverged: the public release ${tag} holds assets that differ from the ones in ${input.directory}; a public release is never rewritten, release a new version`,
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
    await writeFile(notesFile, await input.notes());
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

const named = (packages: readonly ResolvedLibraryPackage[]) =>
  packages.map((item) => `${item.name}@${item.version}`).join(', ');

/** The commit a pushed tag names. */
const taggedCommit = (context: ReleaseContext) =>
  releaseAnswer(context, ['git', 'rev-parse', `refs/tags/${context.tag}^{commit}`]);

/**
 * npm publishes from GitHub Actions, where the trusted publisher lives, so the provenance names
 * the tag. A dispatched workflow runs on the tag's own ref, and the run watched is the one the
 * dispatch created: its id is read from the dispatch, not guessed from a list. A workflow the push
 * of the tag started is found by the exact commit the tag names. A tag whose packages the registry
 * already holds is not published again.
 */
export async function npmStage(
  context: ReleaseContext,
  input: {
    repository: string;
    trigger: LibraryNpmTrigger;
    packages: readonly ResolvedLibraryPackage[];
    /** The tag's assets on the node, relative to the checkout, when the node built them. */
    directory: string | null;
    published?: RegistryHasVersion;
    watch?: (runId: number) => Promise<void>;
    sleep?: (milliseconds: number) => Promise<void>;
  },
): Promise<void> {
  const { tag } = context;
  const { trigger } = input;
  const published = input.published ?? registryHasVersion;
  let held = true;
  for (const item of input.packages)
    if (!(await published(item.name, item.version))) held = false;
  if (held) {
    context.say(`✓ npm: ${named(input.packages)} is already in the registry`);
    return;
  }
  if (trigger.kind === 'tag-push') {
    await requireGreenWorkflowRun(context, {
      repository: input.repository,
      workflow: trigger.workflow,
      voice: 'npm',
      sha: await taggedCommit(context),
      event: 'push',
      branch: tag,
      awaitListing: true,
      ...(input.watch === undefined ? {} : { watch: input.watch }),
      ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
    });
    context.say(
      `✓ npm: ${trigger.workflow} on ${tag} published ${named(input.packages)}`,
    );
    return;
  }
  const fields = await trigger.inputs({
    root: context.root,
    tag,
    directory: input.directory === null ? null : path.join(context.root, input.directory),
  });
  const runId = parseWorkflowRunId(
    await releaseAnswer(context, [
      'gh',
      'workflow',
      'run',
      trigger.workflow,
      '--repo',
      input.repository,
      '--ref',
      tag,
      ...Object.entries(fields).flatMap(([key, value]) => ['--field', `${key}=${value}`]),
    ]),
  );
  context.say(`→ npm: ${trigger.workflow} run ${runId} on ${tag}`);
  await (
    input.watch ??
    ((id) =>
      watchWorkflowRun({
        runId: id,
        cwd: context.root,
        repository: input.repository,
        execute: async (spec) =>
          await context.commands.capture(
            [spec.command, ...spec.args],
            spec.timeoutMs === undefined ? undefined : { timeoutMs: spec.timeoutMs },
          ),
      }))
  )(runId);
  context.say(
    `✓ npm: ${trigger.workflow} run ${runId} published ${named(input.packages)}`,
  );
}

/** Every asset of the tag's GitHub Release, draft or public, into `directory`. */
export async function downloadReleaseAssets(
  context: ReleaseContext,
  input: { repository: string; directory: string },
): Promise<void> {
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
      input.directory,
    ],
    { timeoutMs: 600_000 },
  );
}

/**
 * The archives of the tag where an outsider finds them: the release assets, or the artifact of a
 * run on the tagged commit. The run is chosen by its head branch too, because one commit is run
 * more than once — by the push of the candidate branch, of the release branch, of the tag: the
 * npm workflow's artifact is in the run of the tag, another workflow's in the run of the candidate
 * branch, which is the run that proved the candidate.
 */
async function downloadArchives(
  context: ReleaseContext,
  input: {
    repository: string;
    archives: LibraryArchiveSource;
    workflow: string;
    sha: string;
    candidateBranch: string;
    directory: string;
  },
): Promise<void> {
  if (input.archives.kind === 'release-asset') {
    await downloadReleaseAssets(context, input);
    return;
  }
  const workflow = input.archives.workflow ?? input.workflow;
  const branch = workflow === input.workflow ? context.tag : input.candidateBranch;
  const run = await workflowRunOf(context, {
    repository: input.repository,
    workflow,
    sha: input.sha,
    branch,
  });
  if (run === null)
    throw new Error(
      `release-npm-run-missing: no ${workflow} run of ${branch} at ${input.sha.slice(0, 12)} holds the artifact ${input.archives.name}`,
    );
  await releaseAnswer(
    context,
    [
      'gh',
      'run',
      'download',
      String(run.id),
      '--repo',
      input.repository,
      '--name',
      input.archives.name,
      '--dir',
      input.directory,
    ],
    { timeoutMs: 600_000 },
  );
}

/**
 * The release as an outsider gets it: signed assets downloaded from GitHub verify under the pinned
 * key, and npm serves every archive of the tag with a provenance bound to the tag and its commit.
 * Assets that do not verify stop the release before npm is asked.
 */
export async function verifyStage(
  context: ReleaseContext,
  input: {
    repository: string;
    packages: readonly ResolvedLibraryPackage[];
    /** The workflow npm publishes from, which the provenance must name. */
    workflow: string;
    archives: LibraryArchiveSource;
    /** The check under the pinned key; absent when nothing is signed. */
    verify: VerifyAssets | null;
    /** The prefix of the candidate branch whose run built a workflow artifact. */
    branchPrefix?: string;
    verifyNpm?: typeof verifyTrustedNpmPackages;
  },
): Promise<void> {
  const { tag } = context;
  const sha = await taggedCommit(context);
  await withRunScratch({ prefix: 'release-verify' }, async (scratch) => {
    const releaseDirectory = path.join(scratch.root, 'release');
    await downloadArchives(context, {
      repository: input.repository,
      archives: input.archives,
      workflow: input.workflow,
      sha,
      candidateBranch: candidateBranch(context.version, sha, input.branchPrefix),
      directory: releaseDirectory,
    });
    if (input.verify !== null) {
      await input.verify(releaseDirectory);
      context.say(`✓ verify: the assets of ${tag} on GitHub verify under the pinned key`);
    }
    const packages = [];
    for (const item of input.packages) {
      const archivePath = path.join(releaseDirectory, item.archive);
      packages.push({
        name: item.name,
        version: item.version,
        archivePath,
        bytes: (await stat(archivePath)).size,
        sha256: await fileSha256(archivePath),
      });
    }
    const verified = await (input.verifyNpm ?? verifyTrustedNpmPackages)({
      packages,
      source: {
        repository: input.repository,
        tag,
        sha,
        workflowPath: `.github/workflows/${input.workflow}`,
      },
      waitForVisibility: true,
      visibilityTimeoutMs: NPM_VISIBILITY_TIMEOUT_MS,
    });
    if (verified.length !== packages.length)
      throw new Error(
        `release-npm-unverified: the npm verification returned ${verified.length} record(s) for ${packages.length} package(s)`,
      );
    for (const record of verified)
      context.say(
        `✓ verify: npm serves the ${input.verify === null ? '' : 'signed '}archive (${record.integrity}) with provenance from ${record.workflowRef} at ${record.sha.slice(0, 12)}`,
      );
  });
}

/** The verified draft becomes the public release: from here whoever reads it takes the version. */
export async function publishReleaseStage(
  context: ReleaseContext,
  input: { repository: string; latest: boolean },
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
    input.latest ? '--latest' : '--latest=false',
  ]);
  context.say(`✓ publish-release: ${context.tag} is public`);
}
