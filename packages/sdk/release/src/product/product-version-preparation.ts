import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CONSUMER_RECEIPT_PATH } from '../../../src/accountability/schemas.ts';
import { canonicalJson, commandText, runFiniteCommand } from '../../../src/index.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { REPOSITORY_CONTENT_MAX_BYTES } from '../engine/command.ts';
import { RequestedComponentsSchema } from '../plan/component-selection.ts';
import { type ReleaseUnit, ReleaseUnitSchema } from '../release/unit-contract.ts';
import {
  changelogSectionOf,
  nextVersionNotes,
  releaseNotesMissing,
  type SupersededVersion,
} from './product-changelog.ts';
import { deliversTagged, readProductReleaseSource } from './product-release-preflight.ts';
import { CalendarVersionSchema, planCalendarVersion } from './product-version.ts';
import {
  leadingNotesItem,
  PRODUCT_VERSION_COMMIT_FORMAT,
  productVersionCommitMessage,
} from './product-version-commit.ts';

/**
 * Names committed product source before the node's gates. An annotated tag binds the selected
 * composition to its SHA; repeating that composition preserves the candidate identity.
 * Calendar changes create a version commit and tag. SemVer changes require an explicit
 * compatibility decision. Branch and new tags are published when origin is configured.
 * Nothing is written before `admitNaming` admits the source the name is given to.
 */

type ProductVersionPreparation = { components?: string[] } & (
  | {
      status: 'current' | 'tagged' | 'unchanged';
      version: string;
      tag: string;
      sha: string;
    }
  | {
      status: 'bumped';
      version: string;
      tag: string;
      sha: string;
      previousVersion: string;
    }
);

const CandidateCompositionSchema = z.strictObject({
  schema: z.literal('product-candidate-composition/v1'),
  unitId: z.string().min(1),
  version: z.string().min(1),
  components: RequestedComponentsSchema,
});

/** The annotated tag binds a composition to its commit without a second candidate registry. */
function candidateTagMessage(unit: ReleaseUnit, version: string, components?: string[]) {
  return components === undefined
    ? `${unit.id} ${version}`
    : canonicalJson(
        CandidateCompositionSchema.parse({
          schema: 'product-candidate-composition/v1',
          unitId: unit.id,
          version,
          components,
        }),
      );
}

interface GitResult {
  code: number;
  out: string;
  error: string;
}

async function run(
  root: string,
  args: string[],
  options: { trim?: boolean } = {},
): Promise<GitResult> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd: root,
    // The version commit is authored with whatever identity the operator's git configuration
    // gives; a declared empty environment has no HOME and no configuration to read.
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES } },
    timeoutMs: 60_000,
  });
  if (result.exitCode === null)
    throw new Error(
      `product-version-git-failed: git ${args[0]}: terminated by ${result.signal}`,
    );
  return {
    code: result.exitCode,
    out: commandText(result, 'stdout', { trim: options.trim ?? true }),
    error: commandText(result, 'stderr', { trim: true }),
  };
}

async function git(
  root: string,
  args: string[],
  options: { trim?: boolean } = {},
): Promise<string> {
  const result = await run(root, args, options);
  if (result.code !== 0)
    throw new Error(`product-version-git-failed: git ${args[0]}: ${result.error}`);
  return result.out;
}

/**
 * The commits whose proof admits a name for `head`: `head` itself, and for a version commit of
 * this unit — its tag on it, and nothing changed from its first parent but the unit's own manifest,
 * members and changelog — also that parent, whose source the version commit only numbers. Named
 * again with another composition, it is admitted by a gate of either.
 */
async function namedSources(
  root: string,
  unit: ReleaseUnit,
  head: string,
  tagged: string | null,
): Promise<string[]> {
  if (tagged !== head) return [head];
  const parent = await run(root, ['rev-parse', '--verify', '--quiet', `${head}^1`]);
  if (parent.code !== 0) return [head];
  const changed = (await git(root, ['diff', '--name-only', '-z', parent.out, head]))
    .split('\0')
    .filter(Boolean);
  const own = new Set([...unit.members, unit.manifest, unit.changelog]);
  return changed.length > 0 && changed.every((file) => own.has(file))
    ? [head, parent.out]
    : [head];
}

async function taggedCommit(root: string, tag: string): Promise<string | null> {
  const result = await run(root, [
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/tags/${tag}^{commit}`,
  ]);
  return result.code === 0 ? result.out : null;
}

/**
 * The commit a committed release of `head` deploys.
 *
 * A commit on top of a published version that touches nothing the unit delivers (a task file, a
 * document) is that published release, so its identity is the tag's commit: the engine already
 * refuses to publish documentation-only source under a released number, and deploying `head`
 * would put the version on a commit its tag does not name. Anything else deploys `head`.
 */
export async function publishedDeliveryCommit(input: {
  repositoryRoot: string;
  unit: ReleaseUnit;
  head: string;
}): Promise<string> {
  const unit = ReleaseUnitSchema.parse(input.unit);
  const { tag, manifest } = await readProductReleaseSource({
    repositoryRoot: input.repositoryRoot,
    sha: input.head,
    unit,
  });
  const tagged = await taggedCommit(input.repositoryRoot, tag);
  if (tagged === null || tagged === input.head) return input.head;
  return (await deliversTagged(input.repositoryRoot, unit, manifest.version, tagged, {
    sha: input.head,
  }))
    ? tagged
    : input.head;
}

/** Replaces the manifest's own `"version"` value without reformatting the file. */
function withVersion(text: string, from: string, to: string): string {
  const pattern = new RegExp(`("version"\\s*:\\s*")${from.replaceAll('.', '\\.')}(")`);
  if (!pattern.test(text)) throw new Error('product-version-manifest-unwritable');
  return text.replace(pattern, `$1${to}$2`);
}

async function publish(
  root: string,
  branch: string,
  sha: string,
  tag: string,
  options?: { resume: () => Promise<void> } | { observe: true },
): Promise<void> {
  const remotes = (await git(root, ['remote'])).split('\n');
  if (!remotes.includes('origin')) {
    if (options && 'observe' in options)
      throw new Error('product-candidate-not-published: origin is missing');
    return;
  }
  const branchRef = `refs/heads/${branch}`;
  const tagRef = `refs/tags/${tag}`;
  const [tagObject, commit] = (
    await git(root, ['--no-replace-objects', 'rev-parse', tagRef, `${tagRef}^{commit}`])
  ).split('\n');
  if (!tagObject || commit !== sha)
    throw new Error(`product-version-tag-moved: ${tagRef} does not name ${sha}`);
  let branchSource = sha;
  if (options) {
    const refs = (
      await git(root, ['ls-remote', '--refs', 'origin', branchRef, tagRef])
    ).split('\n');
    const publishedBranch = refs
      .find((row) => row.endsWith(`\t${branchRef}`))
      ?.split('\t')[0];
    const tagMatches = refs.includes(`${tagObject}\t${tagRef}`);
    if ('observe' in options) {
      if (publishedBranch !== sha || !tagMatches)
        throw new Error(
          `product-candidate-not-published: origin must hold ${branchRef} at ${sha} and ${tagRef} at ${tagObject}`,
        );
      return;
    }
    if (publishedBranch && publishedBranch !== sha) {
      // A different clone may have advanced the branch since this clone last fetched.
      const present = await run(root, [
        '--no-replace-objects',
        'cat-file',
        '-e',
        `${publishedBranch}^{commit}`,
      ]);
      if (present.code !== 0)
        await git(root, [
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-write-fetch-head',
          '--refmap=',
          'origin',
          publishedBranch,
        ]);
      const descendant = await run(root, [
        '--no-replace-objects',
        'merge-base',
        '--is-ancestor',
        sha,
        publishedBranch,
      ]);
      if (descendant.code === 0) branchSource = publishedBranch;
    }
    if (publishedBranch === branchSource && tagMatches) return;
    await options.resume();
  }
  await git(root, [
    'push',
    '--quiet',
    '--atomic',
    'origin',
    `${branchSource}:${branchRef}`,
    `${tagObject}:${tagRef}`,
  ]);
}

/**
 * The release the deployment being released serves, as the planner read it: `known: false` when
 * the transport does not read the deployment (a hosted run), `sha: null` when it serves nothing.
 * Naming only uses it for the words of a refusal; it never decides a name.
 */
export type NamingServing = { known: true; sha: string | null } | { known: false };

/** How the served commit relates to `commit`, by git ancestry in this repository. */
async function servingRelation(
  root: string,
  commit: string,
  serving: NamingServing | undefined,
): Promise<SupersededVersion['serving']> {
  if (!serving?.known) return { relation: 'unknown' };
  if (serving.sha === null) return { relation: 'none' };
  const ancestry = await run(root, ['merge-base', '--is-ancestor', commit, serving.sha]);
  if (ancestry.code === 0) return { relation: 'contains', sha: serving.sha };
  if (ancestry.code === 1) return { relation: 'lacks', sha: serving.sha };
  return { relation: 'unknown' };
}

export async function prepareProductReleaseVersion(input: {
  repositoryRoot: string;
  branch: string;
  expectedHead?: string;
  unit: ReleaseUnit;
  now?: Date;
  invocationComponents?: string[];
  /** The release this deployment serves; named in a refusal for missing notes. */
  serving?: NamingServing;
  /** Hosted transport and a captured predecessor grant both require an existing candidate. */
  requirePrepared?: boolean;
  /** The outer hosted dispatcher has no serving view from which to infer a component set. */
  readPreparedComponents?: boolean;
  /** A hosted checkout must be able to fetch the exact annotated candidate. */
  requirePublished?: boolean;
  /**
   * Admits a name when one of `sources` is proven, or throws naming the first; called before the
   * first write of a naming that writes anything (a tag, a version commit) and never for one that
   * writes nothing.
   */
  admitNaming: (sources: readonly string[]) => Promise<void>;
}): Promise<ProductVersionPreparation> {
  const unit = ReleaseUnitSchema.parse(input.unit);
  const root = input.repositoryRoot;
  const current = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current !== input.branch)
    throw new Error(
      `product-version-wrong-branch: releases are named on ${input.branch}, not ${current}`,
    );
  const head = await git(root, ['rev-parse', 'HEAD']);
  if (input.expectedHead !== undefined && head !== input.expectedHead)
    throw new Error('product-version-head-moved: the checkout changed after planning');
  const admit = async (sources: readonly string[]) => {
    await input.admitNaming(sources);
    const [branch, sha] = await Promise.all([
      git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(root, ['rev-parse', 'HEAD']),
    ]);
    if (branch !== input.branch || sha !== head)
      throw new Error('product-version-head-moved: the checkout changed before naming');
  };
  const { manifest, tag } = await readProductReleaseSource({
    repositoryRoot: root,
    sha: head,
    unit,
  });
  const version = manifest.version;
  const tagged = await taggedCommit(root, tag);
  const message = candidateTagMessage(unit, version, input.invocationComponents);
  const tagMessage =
    tagged === null
      ? null
      : await git(root, ['for-each-ref', '--format=%(contents)', `refs/tags/${tag}`]);
  const sameComposition = tagMessage === message;
  /*
   * The tag's delivery is the one this release would deliver: nothing it ships changed since. The
   * same composition of it is the tagged release itself — a commit beside the delivery (a task
   * file, a fix on the node) does not take a number its notes do not describe.
   */
  const sameDelivery =
    tagged !== null && (await deliversTagged(root, unit, version, tagged, { sha: head }));
  const selectionMatches = input.invocationComponents === undefined || sameComposition;
  if (input.requirePrepared && !(selectionMatches && sameDelivery))
    throw new Error(
      'product-candidate-not-prepared: run deploy prepare with the same component selection from a machine with access to the target, then use its final SHA',
    );
  let preparedComponents: string[] | undefined;
  if (input.readPreparedComponents && tagMessage !== null) {
    const prepared = CandidateCompositionSchema.safeParse(parseJsonOrNull(tagMessage));
    if (
      prepared.success &&
      prepared.data.unitId === unit.id &&
      prepared.data.version === version
    )
      preparedComponents = prepared.data.components;
  }
  const composition =
    preparedComponents === undefined ? {} : { components: preparedComponents };
  if (tagged !== null && sameDelivery && selectionMatches) {
    if (input.requirePublished)
      await publish(root, input.branch, tagged, tag, { observe: true });
    else if (!input.requirePrepared)
      await publish(root, input.branch, tagged, tag, {
        resume: async () => admit(await namedSources(root, unit, tagged, tagged)),
      });
    return {
      status: tagged === head ? 'current' : 'unchanged',
      version,
      tag,
      sha: tagged,
      ...composition,
    };
  }
  if (tagged === null) {
    await admit([head]);
    await git(root, ['tag', '-a', tag, '-m', message, head]);
    await publish(root, input.branch, head, tag);
    return { status: 'tagged', version, tag, sha: head };
  }

  const strategy = unit.versionStrategy;
  if (!strategy)
    throw new Error(
      `product-version-not-bumped: ${version} is published at ${tagged.slice(0, 12)} and the delivery changed; choose the next version in ${unit.manifest}`,
    );
  const own = [...unit.members, unit.manifest, unit.changelog];
  if (own.includes(CONSUMER_RECEIPT_PATH))
    throw new Error('product-version-cannot-rewrite-consumer-receipt');
  const dirty = await git(root, ['status', '--porcelain', '--', ...own]);
  if (dirty)
    throw new Error(
      `product-version-files-uncommitted: ${own.join(', ')} have uncommitted changes`,
    );
  const published = (await git(root, ['tag', '--list', `${unit.tagPrefix}*`]))
    .split('\n')
    .filter(Boolean)
    .map((name) => name.slice(unit.tagPrefix.length))
    .filter((candidate) => CalendarVersionSchema.safeParse(candidate).success);
  const next = planCalendarVersion({
    timeZone: strategy.timeZone,
    instant: input.now ?? new Date(),
    existingVersions: [...published, version],
  });
  /*
   * Every new text is computed before the first write: a refusal leaves the tree as it was. The
   * notes are judged before the gate is asked, because new notes are a new commit and a new gate.
   */
  const changelog = path.join(root, unit.changelog);
  const priorNotes = await readFile(changelog, 'utf8');
  const components = input.invocationComponents
    ? { components: input.invocationComponents }
    : {};
  const preparedNotes = nextVersionNotes(priorNotes, next, {
    ...components,
    notesRequired: !sameDelivery,
  });
  if (preparedNotes === null)
    throw releaseNotesMissing({
      next,
      changelogFile: unit.changelog,
      changelog: priorNotes,
      ...components,
      superseded: {
        version,
        tag,
        sha: tagged,
        serving: await servingRelation(root, tagged, input.serving),
      },
      by: 'naming',
    });
  await admit(await namedSources(root, unit, head, tagged));
  if (await git(root, ['status', '--porcelain', '--', ...own]))
    throw new Error(
      `product-version-files-uncommitted: ${own.join(', ')} changed before naming`,
    );
  const writes: [string, string][] = [[changelog, preparedNotes]];
  const [sourceCommit, subject, ...trailer] = (
    await git(
      root,
      [
        '--no-replace-objects',
        'show',
        '--no-patch',
        '--no-show-signature',
        `--format=${PRODUCT_VERSION_COMMIT_FORMAT}`,
        `${head}^{commit}`,
        '--',
      ],
      { trim: false },
    )
  ).split('\n');
  if (sourceCommit !== head || subject === undefined)
    throw new Error('product-version-source-unavailable');
  const commitMessage = productVersionCommitMessage({
    head,
    subject,
    notesSubject: leadingNotesItem(changelogSectionOf(preparedNotes, next)?.notes ?? ''),
    provenance: trailer.join('\n').trim(),
    unitId: unit.id,
    version: next,
  });
  for (const file of [unit.manifest, ...unit.members]) {
    const absolute = path.join(root, file);
    writes.push([absolute, withVersion(await readFile(absolute, 'utf8'), version, next)]);
  }
  for (const [file, text] of writes) await writeFile(file, text);
  await git(root, ['commit', '--quiet', '-m', commitMessage, '--', ...own]);
  const sha = await git(root, ['rev-parse', 'HEAD']);
  // The version commit stands on the admitted source; one on a HEAD that moved since is not named.
  const [parent, receiptChanges] = await Promise.all([
    git(root, ['rev-parse', `${sha}^1`]),
    git(root, [
      '--no-replace-objects',
      'diff',
      '--name-only',
      head,
      sha,
      '--',
      CONSUMER_RECEIPT_PATH,
    ]),
  ]);
  if (parent !== head)
    throw new Error(
      `product-version-head-moved: the version commit ${sha.slice(0, 12)} does not stand on the admitted ${head.slice(0, 12)}; it is on the branch untagged and unpublished`,
    );
  if (receiptChanges)
    throw new Error(
      `product-version-consumer-receipt-changed: the version commit ${sha.slice(0, 12)} changed ${CONSUMER_RECEIPT_PATH} and is untagged and unpublished`,
    );
  const nextTag = `${unit.tagPrefix}${next}`;
  await git(root, [
    'tag',
    '-a',
    nextTag,
    '-m',
    candidateTagMessage(unit, next, input.invocationComponents),
    sha,
  ]);
  await publish(root, input.branch, sha, nextTag);
  return { status: 'bumped', version: next, tag: nextTag, sha, previousVersion: version };
}
