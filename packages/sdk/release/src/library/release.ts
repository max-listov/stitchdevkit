import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ReleaseActor, ReleaseAttemptNumber } from '../../../src/release-actor.ts';
import type { NpmRegistryFetch } from '../npm/contracts.ts';
import type { verifyTrustedNpmPackages } from '../npm/verify.ts';
import type { publishProductVersion } from '../product/product-version-git.ts';
import { resolveNextPublicationAttemptNumber } from '../publication/attempt-number.ts';
import {
  type ConductedOutcome,
  type ConductedPublication,
  type ConductedStage,
  commandPublicationJournal,
  conductPublication,
  type PublicationConductorJournal,
} from '../publication/conductor.ts';
import { defaultPublicationRoot } from '../publication/observe-cli.ts';
import { assertPublicationProjectMatchesRepository } from '../publication/project-id-guard.ts';
import { resolveReleaseActorAsync } from '../release/actor-resolve.ts';
import {
  ReleaseContentSourceUnavailableError,
  readDeclaredReleaseContent,
} from '../release/content.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  type ReleaseContent,
} from '../release/content-contract.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import { collectAutoReleaseIntent } from '../release/work-items-collect.ts';
import {
  checkoutGit,
  prepareCandidate,
  type ReleaseGit,
  requireHeadAtReleaseTags,
} from './candidate.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';
import {
  type LibraryArchiveSource,
  type LibraryReleaseDeclaration,
  libraryDeclarationRefusal,
  npmArchiveName,
  type ResolvedLibraryTag,
} from './contract.ts';
import { githubReleaseStage, publishReleaseStage, verifyStage } from './forge-stages.ts';
import type { RegistryHasVersion } from './npm-registry-wait.ts';
import { npmStage } from './npm-stage.ts';
import {
  nodeReceiptStage,
  workflowRunSettleStage,
  workflowRunStartStage,
} from './proofs.ts';
import { isPostPushStage, libraryReleaseStages, libraryStagePlan } from './stage-plan.ts';
import { candidateStage, commitStage, pushStage, tagStage } from './tree-stages.ts';

const ManifestSchema = z.looseObject({ version: z.string().min(1) });

function commandsGit(context: ReleaseContext): ReleaseGit {
  return async (args) => await releaseAnswer(context, ['git', ...args]);
}

/** The tags of a release with the versions and archives of their packages. */
export async function resolveLibraryTags(
  declaration: LibraryReleaseDeclaration,
  input: { root: string; version: string },
): Promise<ResolvedLibraryTag[]> {
  const resolved: ResolvedLibraryTag[] = [];
  for (const tag of declaration.tags) {
    const packages = [];
    for (const item of tag.packages) {
      let version = input.version;
      if (item.manifest !== undefined) {
        const file = path.join(input.root, item.manifest);
        const parsed = ManifestSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
        if (!parsed.success)
          throw new Error(`library-manifest-invalid: ${item.manifest} names no version`);
        version = parsed.data.version;
      }
      packages.push({
        name: item.name,
        version,
        archive: (item.archive ?? ((v: string) => npmArchiveName(item.name, v)))(version),
        ...(item.source === undefined ? {} : { source: item.source }),
      });
    }
    const [lead] = packages;
    if (lead === undefined)
      throw new Error(
        `library-package-missing: the tag ${tag.prefix}<version> publishes no package`,
      );
    const name = `${tag.prefix}${lead.version}`;
    if (resolved.some((earlier) => earlier.name === name))
      throw new Error(`library-tag-repeated: two tags are named ${name}`);
    resolved.push({
      name,
      version: lead.version,
      packages,
      latest: tag.latest,
    });
  }
  return resolved;
}

/** What a stage takes from the world beside the declaration: the seams its tests replace. */
export interface LibraryStageSeams {
  /** The message of the release commit, for the candidate of an uncommitted tree. */
  messageFile?: string;
  /** The prepared candidate SHA this release run is pinned to across tree stages. */
  candidateSha?: string;
  git?: ReleaseGit;
  watch?: (runId: number) => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  retryPollMs?: number;
  verifyOrigin?: (input: { root: string; repository: string }) => Promise<void>;
  publish?: typeof publishProductVersion;
  published?: RegistryHasVersion;
  registryFetch?: NpmRegistryFetch;
  now?: () => number;
  npmVisibilityTimeoutMs?: number;
  npmVisibilityPollIntervalMs?: number;
  verifyNpm?: typeof verifyTrustedNpmPackages;
}

/**
 * Run one stage of a library release in this process: the stage's process runs this, with the
 * context of its checkout. A stage that acts on a tag runs once for every tag of the release.
 */
export async function runLibraryStage(
  declaration: LibraryReleaseDeclaration,
  context: ReleaseContext,
  stage: string,
  seams?: LibraryStageSeams,
): Promise<void> {
  const resolvedSeams: LibraryStageSeams = seams ?? {};
  const refusal = libraryDeclarationRefusal(declaration);
  if (refusal) throw new Error(refusal);
  const planned = libraryStagePlan(declaration).find((entry) => entry.name === stage);
  if (planned === undefined)
    throw new Error(`library-stage-unknown: ${stage} is not a stage of this release`);
  const { repository } = declaration.forge;
  const { assets } = declaration;
  const branchPrefix = declaration.candidate?.branchPrefix;
  const expectedSha =
    resolvedSeams.candidateSha === undefined
      ? {}
      : { expectedSha: resolvedSeams.candidateSha };
  const git = resolvedSeams.git === undefined ? {} : { git: resolvedSeams.git };
  const watch = resolvedSeams.watch === undefined ? {} : { watch: resolvedSeams.watch };
  if (planned.kind === 'candidate')
    return await candidateStage(context, {
      repository,
      messageFile: resolvedSeams.messageFile,
      ...expectedSha,
      ...git,
      ...(branchPrefix === undefined ? {} : { branchPrefix: branchPrefix }),
      ...(declaration.pushTimeoutMs === undefined
        ? {}
        : { pushTimeoutMs: declaration.pushTimeoutMs }),
      tags: async () =>
        (await resolveLibraryTags(declaration, context)).map((tag) => tag.name),
      ...(resolvedSeams.verifyOrigin === undefined
        ? {}
        : { verifyOrigin: resolvedSeams.verifyOrigin }),
    });
  if (planned.kind === 'workflow-start')
    return await workflowRunStartStage(context, {
      repository,
      proof: planned.proof,
      ...expectedSha,
      ...(branchPrefix === undefined ? {} : { branchPrefix: branchPrefix }),
      ...git,
    });
  if (planned.kind === 'node-receipt')
    return await nodeReceiptStage(context, planned.proof);
  if (planned.kind === 'workflow-settle')
    return await workflowRunSettleStage(context, {
      repository,
      proof: planned.proof,
      ...expectedSha,
      ...(branchPrefix === undefined ? {} : { branchPrefix }),
      ...git,
      ...watch,
      ...(resolvedSeams.sleep === undefined ? {} : { sleep: resolvedSeams.sleep }),
      ...(resolvedSeams.retryPollMs === undefined
        ? {}
        : { retryPollMs: resolvedSeams.retryPollMs }),
      ...(resolvedSeams.now === undefined ? {} : { now: resolvedSeams.now }),
    });
  if (planned.kind === 'commit')
    return await commitStage(context, {
      proofs: declaration.proofs,
      ...expectedSha,
      ...git,
    });
  const tags = await resolveLibraryTags(declaration, context);
  const [lead, ...rest] = tags.map((tag) => tag.name);
  if (lead === undefined) throw new Error('library-tag-missing: the release has no tag');
  if (planned.kind === 'tag') {
    const { tagRefusal } = declaration;
    return await tagStage(context, {
      repository,
      tags: tags.map((tag) => ({ name: tag.name, message: declaration.tagMessage(tag) })),
      proofs: declaration.proofs,
      ...expectedSha,
      ...(branchPrefix === undefined ? {} : { branchPrefix }),
      ...watch,
      ...(resolvedSeams.sleep === undefined ? {} : { sleep: resolvedSeams.sleep }),
      ...(resolvedSeams.retryPollMs === undefined
        ? {}
        : { retryPollMs: resolvedSeams.retryPollMs }),
      ...(resolvedSeams.now === undefined ? {} : { now: resolvedSeams.now }),
      ...(tagRefusal === undefined
        ? {}
        : {
            refusal: () => tagRefusal({ root: context.root, version: context.version }),
          }),
    });
  }
  if (planned.kind === 'push')
    return await pushStage(context, {
      repository,
      tags: [lead, ...rest],
      ...expectedSha,
      ...(branchPrefix === undefined ? {} : { branchPrefix: branchPrefix }),
      ...(declaration.pushTimeoutMs === undefined
        ? {}
        : { pushTimeoutMs: declaration.pushTimeoutMs }),
      ...(resolvedSeams.verifyOrigin === undefined
        ? {}
        : { verifyOrigin: resolvedSeams.verifyOrigin }),
      ...(resolvedSeams.publish === undefined ? {} : { publish: resolvedSeams.publish }),
    });
  await requireHeadAtReleaseTags(
    resolvedSeams.git ?? commandsGit(context),
    [lead, ...rest],
    resolvedSeams.candidateSha,
  );
  if (planned.kind === 'after')
    return 'run' in planned.stage
      ? await planned.stage.run(context, { repository })
      : undefined;
  if (planned.kind === 'assets') {
    if (assets.builtOn !== 'node') throw new Error('library-assets-not-built-here');
    return await assets.build(context, { repository, signer: assets.signer });
  }
  for (const tag of tags)
    await runTagStage(
      declaration,
      { ...context, tag: tag.name },
      planned.kind,
      tag,
      resolvedSeams,
    );
}

async function runTagStage(
  declaration: LibraryReleaseDeclaration,
  context: ReleaseContext,
  kind: 'github-release' | 'npm' | 'verify' | 'publish-release',
  tag: ResolvedLibraryTag,
  seams: LibraryStageSeams,
): Promise<void> {
  const { repository } = declaration.forge;
  const { assets, npm } = declaration;
  const directory = assets.builtOn === 'node' ? assets.directory(tag.name) : null;
  if (kind === 'github-release') {
    if (assets.builtOn !== 'node' || directory === null)
      throw new Error('library-assets-not-built-here');
    const title =
      declaration.releaseTitle === undefined ? undefined : declaration.releaseTitle(tag);
    return await githubReleaseStage(context, {
      repository,
      directory,
      ...(title === undefined ? {} : { title }),
      notes: () =>
        assets.notes({
          root: context.root,
          version: tag.version,
          tag: tag.name,
          directory: path.join(context.root, directory),
        }),
    });
  }
  if (kind === 'npm')
    return await npmStage(context, {
      repository,
      trigger: npm,
      packages: tag.packages,
      directory,
      githubRelease: declaration.githubRelease,
      ...(seams.published === undefined ? {} : { published: seams.published }),
      ...(seams.watch === undefined ? {} : { watch: seams.watch }),
      ...(seams.sleep === undefined ? {} : { sleep: seams.sleep }),
      ...(seams.registryFetch === undefined
        ? {}
        : { registryFetch: seams.registryFetch }),
      ...(seams.now === undefined ? {} : { now: seams.now }),
      ...(seams.npmVisibilityTimeoutMs === undefined
        ? {}
        : { visibilityTimeoutMs: seams.npmVisibilityTimeoutMs }),
      ...(seams.npmVisibilityPollIntervalMs === undefined
        ? {}
        : { visibilityPollIntervalMs: seams.npmVisibilityPollIntervalMs }),
    });
  if (kind === 'verify') {
    const archives: LibraryArchiveSource =
      assets.builtOn === 'node' ? { kind: 'release-asset' } : assets.archives;
    let defaultArchiveEvent: string | undefined;
    if (
      archives.kind === 'workflow-artifact' &&
      archives.event === undefined &&
      archives.workflow !== undefined &&
      archives.workflow !== npm.workflow
    ) {
      const matchingProof = declaration.proofs.find(
        (proof) => proof.kind === 'workflow-run' && proof.workflow === archives.workflow,
      );
      if (matchingProof !== undefined && matchingProof.kind === 'workflow-run')
        defaultArchiveEvent =
          matchingProof.event ??
          (matchingProof.start === undefined ? 'push' : 'workflow_dispatch');
    }
    return await verifyStage(context, {
      repository,
      packages: tag.packages,
      workflow: npm.workflow,
      npmTriggerKind: npm.kind,
      ...(defaultArchiveEvent === undefined ? {} : { defaultArchiveEvent }),
      archives,
      verify: assets.verify ?? null,
      ...(declaration.candidate === undefined
        ? {}
        : { branchPrefix: declaration.candidate.branchPrefix }),
      ...(seams.verifyNpm === undefined ? {} : { verifyNpm: seams.verifyNpm }),
    });
  }
  return await publishReleaseStage(context, { repository, latest: tag.latest });
}

function scopeLibraryReleaseContent(
  content: ReleaseContent,
  tagNames: readonly string[],
): ReleaseContent {
  if (content.status !== 'declared' || tagNames.length === 0) return content;
  const tagSet = new Set(tagNames);
  const matching = content.units.filter((entry) =>
    tagSet.has(`${entry.unit.tagPrefix}${entry.version}`),
  );
  return matching.length > 0 ? { ...content, units: matching } : content;
}

async function resolveLibraryReleaseContent(input: {
  root: string;
  sha: string;
  version: string;
  tagNames: readonly string[];
  repositoryId: string;
  explicit?: ReleaseContent;
}): Promise<ReleaseContent> {
  let content: ReleaseContent;
  if (input.explicit !== undefined) {
    content = input.explicit;
  } else {
    try {
      content = await readDeclaredReleaseContent({
        repositoryRoot: input.root,
        sha: input.sha,
        repositoryId: input.repositoryId,
      });
    } catch (error) {
      /*
       * A minimal fixture checkout with no committed root package.json has no declared release
       * units; any error while reading declared release units (missing changelog, invalid or
       * conflicting passport, invalid schema) still fails closed before stage 1.
       */
      if (
        error instanceof ReleaseContentSourceUnavailableError &&
        error.file === 'package.json'
      ) {
        return { status: 'unavailable', reason: 'release-unit-not-declared' };
      }
      throw error;
    }
  }
  const scoped = scopeLibraryReleaseContent(content, input.tagNames);
  assertReleaseContentIdentity(scoped, {
    sha: input.sha,
    version: input.version,
    ...(input.explicit === undefined ? { repositoryId: input.repositoryId } : {}),
  });
  assertReleaseContentNotes(scoped);
  return scoped;
}

async function previousReleaseSha(
  git: ReleaseGit,
  sha: string,
  tagPrefix: string,
): Promise<string | null> {
  try {
    const described = (
      await git([
        'describe',
        '--tags',
        '--abbrev=0',
        '--match',
        `${tagPrefix}*`,
        `${sha}^`,
      ])
    ).trim();
    if (described.length === 0) return null;
    const resolved = (await git(['rev-parse', `${described}^{commit}`])).trim();
    return /^[0-9a-f]{40}$/u.test(resolved) ? resolved : null;
  } catch {
    // tolerates: root commit or missing prior tag simply leaves auto work-item window unavailable
    return null;
  }
}

/**
 * A whole library release as one command: the candidate of the tree is prepared, and every stage
 * runs as its own process, in order, through the publication conductor, which writes each
 * transition to the node's publication journal under the library's identity. One journal record
 * stands for the run, named by its first tag; the other tags and packages travel in the stages.
 */
export async function runLibraryRelease(
  declaration: LibraryReleaseDeclaration,
  input: {
    root: string;
    version: string;
    messageFile?: string;
    releaseContent?: ReleaseContent;
    releaseIntent?: ReleaseIntentDeclaration;
    actor?: ReleaseActor | string;
    attemptNumber?: ReleaseAttemptNumber;
    /** Override publication journal root used to compute `attemptNumber` when omitted. */
    publicationRoot?: string;
    git?: ReleaseGit;
    journal?: PublicationConductorJournal;
    run: (command: readonly [string, ...string[]]) => Promise<number>;
    report?: (line: string) => void;
  },
): Promise<ConductedOutcome | { refusal: string }> {
  const refusal = libraryDeclarationRefusal(declaration);
  if (refusal) return { refusal };
  const git = input.git ?? checkoutGit(input.root);
  let sha: string;
  let tags: ResolvedLibraryTag[];
  let releaseContent: ReleaseContent;
  let actor: ReleaseActor;
  try {
    actor = await resolveReleaseActorAsync(
      input.actor === undefined ? undefined : { explicit: input.actor },
    );
    tags = await resolveLibraryTags(declaration, input);
    sha = (await prepareCandidate(git, input.messageFile)).sha;
    releaseContent = await resolveLibraryReleaseContent({
      root: input.root,
      sha,
      version: input.version,
      tagNames: tags.map((entry) => entry.name),
      repositoryId: declaration.forge.repository,
      ...(input.releaseContent === undefined ? {} : { explicit: input.releaseContent }),
    });
    await assertPublicationProjectMatchesRepository({
      repositoryRoot: input.root,
      projectId: declaration.journal.projectId,
      sha,
      repositoryId: declaration.forge.repository,
      releaseContent,
    });
  } catch (error) {
    return { refusal: error instanceof Error ? error.message : String(error) };
  }
  let releaseIntent = input.releaseIntent;
  if (releaseIntent === undefined && input.git === undefined) {
    try {
      const prefix = declaration.tags[0]?.prefix ?? 'v';
      const previousSha = await previousReleaseSha(git, sha, prefix);
      releaseIntent = await collectAutoReleaseIntent({
        repositoryRoot: input.root,
        sha,
        previousSha,
        projectId: declaration.journal.projectId,
      });
    } catch {
      // tolerates: fail-open automatic work-item collection never stops a library publication
      releaseIntent = undefined;
    }
  }
  const publicationId = randomUUID();
  const attemptNumber =
    input.attemptNumber ??
    (input.publicationRoot !== undefined
      ? await resolveNextPublicationAttemptNumber({
          root: input.publicationRoot,
          identity: declaration.journal,
          currentInvocationId: publicationId,
        })
      : input.journal === undefined
        ? await resolveNextPublicationAttemptNumber({
            root: defaultPublicationRoot(),
            identity: declaration.journal,
            currentInvocationId: publicationId,
          })
        : undefined);
  const tag = tags[0]?.name;
  const tagNames = tags.map((entry) => entry.name);
  const report = input.report ?? ((line: string) => console.log(`→ release: ${line}`));
  const plan = libraryStagePlan(declaration);
  const stages = libraryReleaseStages(declaration, {
    version: input.version,
    candidateSha: sha,
    ...(input.messageFile === undefined ? {} : { messageFile: input.messageFile }),
  });
  const publicReleaseStageKind =
    declaration.githubRelease.order === 'draft-first' &&
    declaration.githubRelease.openedBy === 'stage'
      ? 'publish-release'
      : 'npm';
  const publicReleaseUrl =
    tag === undefined
      ? null
      : `https://github.com/${declaration.forge.repository}/releases/tag/${encodeURIComponent(tag)}`;
  const publication: ConductedPublication = {
    identity: declaration.journal,
    id: publicationId,
    version: input.version,
    sha,
    tag: tag ?? null,
    stages: stages.map((stage) => stage.name),
    releaseContent,
    actor,
    ...(attemptNumber === undefined ? {} : { attemptNumber }),
    ciUrl: null,
    releaseUrl: null,
    ...(releaseIntent === undefined ? {} : { releaseIntent }),
  };
  const conducted: ConductedStage[] = stages.map((stage, index) => {
    const planned = plan[index];
    const postPush = planned !== undefined && isPostPushStage(planned);
    const publishesRelease = planned?.kind === publicReleaseStageKind;
    return {
      name: stage.name,
      run: async () => {
        if (postPush) await requireHeadAtReleaseTags(git, tagNames, sha);
        const exitCode = await input.run(stage.command);
        if (exitCode === 0) {
          if (publishesRelease && publicReleaseUrl !== null) {
            publication.releaseUrl = publicReleaseUrl;
          }
          return;
        }
        if (stage.optional) {
          report(`${stage.name} exited ${exitCode}; the release stands without it`);
          return;
        }
        throw new Error(`${stage.command.join(' ')} exited ${exitCode}`);
      },
    };
  });
  return await conductPublication({
    publication,
    stages: conducted,
    journal: input.journal ?? commandPublicationJournal(),
    report,
  });
}
