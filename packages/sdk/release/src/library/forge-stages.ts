import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { openRunProgress, type RunProgressSession } from '../../../src/run-progress.ts';
import { refusesRealNodeRoot } from '../../../src/run-progress-store.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import {
  NpmPublicationError,
  type TrustedNpmPackageSubject,
  type TrustedNpmSourceOverride,
  TrustedNpmSourceOverrideSchema,
} from '../npm/contracts.ts';
import { verifyTrustedNpmPackages } from '../npm/verify.ts';
import { candidateBranch } from './candidate.ts';
import {
  captureIdempotentGh,
  type ReleaseContext,
  releaseAnswer,
  releaseGhAnswer,
} from './commands.ts';
import type {
  LibraryArchiveSource,
  LibraryNpmTrigger,
  ResolvedLibraryPackage,
  VerifyAssets,
} from './contract.ts';
import { NPM_VISIBILITY_TIMEOUT_MS } from './npm-registry-wait.ts';
import { workflowRunOf } from './proofs.ts';

/**
 * The GitHub and verification stages of a library release that happen outside the checkout, each
 * once per tag: the draft GitHub Release of the assets the node built, the check from the outside,
 * and the opening of the draft. A draft the `publish-release` stage opens becomes public only after
 * `verify`, so a rollout from the latest public release does not begin before npm serves the same
 * bytes. A release the workflow opens, or creates public after npm, is public before `verify` runs.
 */

const GITHUB_RELEASES_PER_PAGE = 100;
const GITHUB_RELEASES_MAX_PAGES = 100;
const DUPLICATED_RELEASE_TITLE_PREFIX = /^([a-z0-9@/_-]+)\s+\1-/i;

function resolveReleaseTitle(tag: string, title: string | undefined): string {
  if (title === undefined) return tag;
  if (/[\r\n]/.test(title)) {
    throw new Error(
      `release-title-invalid: GitHub Release title for ${tag} must be a single line (got ${JSON.stringify(title)})`,
    );
  }
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new Error(
      `release-title-invalid: GitHub Release title for ${tag} must not be empty`,
    );
  }
  if (DUPLICATED_RELEASE_TITLE_PREFIX.test(trimmed)) {
    throw new Error(
      `release-title-invalid: GitHub Release title ${JSON.stringify(trimmed)} repeats its package prefix`,
    );
  }
  return trimmed;
}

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
    const listed = await captureIdempotentGh(context, [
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
    /** Optional human-readable GitHub Release title; defaults to `context.tag`. */
    title?: string;
    notes: () => Promise<string>;
  },
): Promise<void> {
  const { tag } = context;
  const resolvedTitle = resolveReleaseTitle(tag, input.title);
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
        resolvedTitle,
        '--notes-file',
        notesFile,
        ...[...local.keys()].map((name) => path.join(assetsDirectory, name)),
      ],
      { timeoutMs: 600_000 },
    );
  });
  context.say(`✓ github-release: ${tag} holds these ${local.size} assets as a draft`);
}

/** Refuse a GitHub Release whose files are not exactly the ones of `directory`: an upload can stop half way. */
export async function requireGithubReleaseHolds(
  context: ReleaseContext,
  input: { repository: string; directory: string },
): Promise<void> {
  const published = await releaseOnGithub(context, input.repository);
  const local = await digestsOf(path.join(context.root, input.directory));
  if (published === null || !sameAssets(local, published))
    throw new Error(
      `release-assets-diverged: GitHub does not hold the ${local.size} files of ${input.directory} for ${context.tag}; run the release again`,
    );
}

/** The commit a pushed tag names. */
export const taggedCommit = (context: ReleaseContext) =>
  releaseAnswer(context, ['git', 'rev-parse', `refs/tags/${context.tag}^{commit}`]);

/** Every asset of the tag's GitHub Release, draft or public, into `directory`. */
export async function downloadReleaseAssets(
  context: ReleaseContext,
  input: { repository: string; directory: string },
): Promise<void> {
  /* `--clobber`: a repeated download replaces what a cut one left, instead of refusing it. */
  await releaseGhAnswer(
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
      '--clobber',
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
    npmTriggerKind: LibraryNpmTrigger['kind'];
    defaultArchiveEvent?: string;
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
  const event =
    input.archives.event ??
    (workflow === input.workflow
      ? input.npmTriggerKind === 'dispatch'
        ? 'workflow_dispatch'
        : 'push'
      : (input.defaultArchiveEvent ?? 'push'));
  const run = await workflowRunOf(context, {
    repository: input.repository,
    workflow,
    sha: input.sha,
    event,
    branch,
    conclusion: 'success',
  });
  if (run === null)
    throw new Error(
      `release-npm-run-missing: no successful ${event} ${workflow} run of ${branch} at ${input.sha.slice(0, 12)} holds the artifact ${input.archives.name}`,
    );
  await downloadRunArtifact(context, {
    runId: run.id,
    repository: input.repository,
    name: input.archives.name,
    directory: input.directory,
  });
}

/**
 * `gh run download` of one artifact into `directory`, asked again after the forge did not answer.
 *
 * `gh` (2.106.1) has no `--clobber` and refuses to extract over a file an earlier attempt left
 * (`openat <file>: file exists`), so each attempt is told a directory nobody wrote to, and only
 * the attempt that succeeded moves its files into `directory`.
 */
async function downloadRunArtifact(
  context: ReleaseContext,
  input: { runId: number; repository: string; name: string; directory: string },
): Promise<void> {
  const attemptDirectory = (attempt: number) =>
    `${input.directory}.gh-run-download-${attempt}`;
  let succeeded = 0;
  const outcome = await captureIdempotentGh(
    context,
    async (attempt) => {
      succeeded = attempt;
      await rm(attemptDirectory(attempt), { recursive: true, force: true });
      return [
        'gh',
        'run',
        'download',
        String(input.runId),
        '--repo',
        input.repository,
        '--name',
        input.name,
        '--dir',
        attemptDirectory(attempt),
      ];
    },
    { timeoutMs: 600_000 },
  );
  try {
    if (outcome.exitCode !== 0)
      throw new Error(
        `gh run download ${input.runId} --repo ${input.repository} --name ${input.name} exited ${outcome.exitCode}: ${outcome.stderr || outcome.stdout}`,
      );
    await mkdir(input.directory, { recursive: true });
    const downloaded = attemptDirectory(succeeded);
    for (const entry of await readdir(downloaded))
      await rename(path.join(downloaded, entry), path.join(input.directory, entry));
  } finally {
    for (let attempt = 1; attempt <= succeeded; attempt += 1)
      await rm(attemptDirectory(attempt), { recursive: true, force: true });
  }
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
    npmTriggerKind?: LibraryNpmTrigger['kind'];
    defaultArchiveEvent?: string;
    archives: LibraryArchiveSource;
    /** The check under the pinned key; absent when nothing is signed. */
    verify: VerifyAssets | null;
    /** The prefix of the candidate branch whose run built a workflow artifact. */
    branchPrefix?: string;
    project?: string;
    progressRoot?: string;
    environment?: Readonly<Record<string, string | undefined>>;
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
      npmTriggerKind: input.npmTriggerKind ?? 'tag-push',
      ...(input.defaultArchiveEvent === undefined
        ? {}
        : { defaultArchiveEvent: input.defaultArchiveEvent }),
      sha,
      candidateBranch: candidateBranch(context.version, sha, input.branchPrefix),
      directory: releaseDirectory,
    });
    if (input.verify !== null) {
      await input.verify(releaseDirectory);
      context.say(`✓ verify: the assets of ${tag} on GitHub verify under the pinned key`);
    }
    const packages: TrustedNpmPackageSubject[] = [];
    for (const item of input.packages) {
      const archivePath = path.join(releaseDirectory, item.archive);
      const bytes = (await stat(archivePath)).size;
      const sha256 = await fileSha256(archivePath);
      const rawSource =
        typeof item.source === 'function'
          ? await item.source({
              context,
              repository: input.repository,
              tag,
              sha,
              workflow: input.workflow,
              package: item,
              archivePath,
              sha256,
            })
          : item.source;
      let sourceOverride: TrustedNpmSourceOverride | undefined;
      if (rawSource !== undefined && rawSource !== null) {
        const parsed = TrustedNpmSourceOverrideSchema.safeParse(rawSource);
        if (!parsed.success)
          throw new Error(
            `release-npm-source-invalid: ${item.name}@${item.version} returned an invalid provenance source override: ${parsed.error.message}`,
          );
        if (
          (parsed.data.tag !== undefined && parsed.data.sha === undefined) ||
          (parsed.data.sha !== undefined &&
            parsed.data.tag === undefined &&
            parsed.data.workflowRef === undefined)
        )
          throw new Error(
            `release-npm-source-invalid: ${item.name}@${item.version} provenance source override must pair tag or workflowRef with sha`,
          );
        sourceOverride = parsed.data;
      }
      packages.push({
        name: item.name,
        version: item.version,
        archivePath,
        bytes,
        sha256,
        ...(sourceOverride === undefined ? {} : { source: sourceOverride }),
      });
    }
    const packagesLabel = packages
      .map((item) => `${item.name}@${item.version}`)
      .join(', ');
    const canOpenVisibilityWait =
      input.verifyNpm === undefined &&
      (input.progressRoot !== undefined || !refusesRealNodeRoot(input.environment));
    const visibilityWait: RunProgressSession | null = canOpenVisibilityWait
      ? await openRunProgress({
          kind: 'wait',
          label: `verify · npm visibility (${packagesLabel})`.slice(0, 200),
          project: input.project ?? null,
          cwd: context.root,
          deadlineAt: new Date(Date.now() + NPM_VISIBILITY_TIMEOUT_MS),
          steps: [{ name: `waiting for npm visibility (${packagesLabel})`, wave: 1 }],
          ...(input.progressRoot === undefined
            ? {}
            : { progressRoot: input.progressRoot }),
          ...(input.environment === undefined ? {} : { environment: input.environment }),
        })
      : null;
    if (visibilityWait !== null) {
      await visibilityWait.startStep(`waiting for npm visibility (${packagesLabel})`);
    }
    let visibilityOutcome: 'passed' | 'failed' | 'expired' = 'failed';
    let verified: Awaited<ReturnType<typeof verifyTrustedNpmPackages>>;
    try {
      verified = await (input.verifyNpm ?? verifyTrustedNpmPackages)({
        packages,
        source: {
          repository: input.repository,
          tag,
          sha,
          workflowPath: `.github/workflows/${input.workflow}`,
        },
        waitForVisibility: true,
        visibilityTimeoutMs: NPM_VISIBILITY_TIMEOUT_MS,
        ...(visibilityWait === null
          ? {}
          : {
              dependencies: {
                onProgress: (line) => {
                  process.stderr.write(`${line}\n`);
                  // tolerates: observational progress update never interrupts npm verification.
                  void visibilityWait
                    .updateSteps([
                      {
                        name:
                          line.trim() || `waiting for npm visibility (${packagesLabel})`,
                        wave: 1,
                        status: 'running',
                      },
                    ])
                    .catch(() => undefined);
                },
              },
            }),
      });
      visibilityOutcome = 'passed';
    } catch (error) {
      if (error instanceof NpmPublicationError && error.code === 'visibility-timeout') {
        visibilityOutcome = 'expired';
      }
      throw error;
    } finally {
      if (visibilityWait !== null) {
        await visibilityWait.finish(visibilityOutcome);
      }
    }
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
  await releaseGhAnswer(context, [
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
