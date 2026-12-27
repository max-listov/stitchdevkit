import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CONSUMER_RECEIPT_PATH } from '../../../src/accountability/schemas.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { RequestedComponentsSchema } from '../plan/component-selection.ts';
import {
  extractChangelogSummary,
  validateChangelogSummary,
} from '../release/changelog-summary.ts';
import {
  assertCommittedReleaseContentFits,
  assertProductReleaseContentFits,
} from '../release/content-bounds.ts';
import { type ReleaseUnit, ReleaseUnitSchema } from '../release/unit-contract.ts';
import { changelogSectionOf } from './product-changelog.ts';
import { SYNTHETIC_COMPONENTS_ONLY } from './product-changelog-scan.ts';
import { deliversTagged, readProductReleaseSource } from './product-release-preflight.ts';
import { CalendarVersionSchema, planCalendarVersion } from './product-version.ts';
import {
  leadingNotesItem,
  PRODUCT_VERSION_COMMIT_FORMAT,
  productVersionCommitMessage,
} from './product-version-commit.ts';
import {
  namedSources,
  productVersionGit,
  publishProductVersion,
  taggedCommit,
} from './product-version-git.ts';
import {
  type InspectSupersededVersion,
  type NamingServing,
  resolveNextVersionNotes,
} from './product-version-notes-resolution.ts';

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
      carriedNotesFrom?: string;
      /** The commit this one is but for the version and its notes; absent when it holds anything else. */
      namedSource?: string;
    }
);

const CandidateCompositionSchema = z.strictObject({
  schema: z.literal('product-candidate-composition/v1'),
  unitId: z.string().min(1),
  version: z.string().min(1),
  components: RequestedComponentsSchema.or(z.tuple([])),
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

/** Whether `sha` is `head` with exactly these files written: a commit hook may have changed more. */
async function holdsOnlyTheWrites(
  root: string,
  head: string,
  sha: string,
  writes: readonly (readonly [string, string])[],
): Promise<boolean> {
  const changes = await productVersionGit(root, [
    '--no-replace-objects',
    'diff',
    '--no-ext-diff',
    '--no-renames',
    '--raw',
    '-z',
    head,
    sha,
  ]);
  const texts = new Map(writes.map(([file, text]) => [path.relative(root, file), text]));
  const fields = changes.split('\0').filter(Boolean);
  for (let at = 0; at < fields.length; at += 2) {
    const file = fields[at + 1] ?? '';
    const [mode, newMode, , , change] = (fields[at] ?? '').slice(1).split(' ');
    const committed = async () =>
      productVersionGit(root, ['--no-replace-objects', 'show', `${sha}:${file}`], {
        trim: false,
      });
    if (change !== 'M' || mode !== newMode) return false;
    if (!texts.has(file) || texts.get(file) !== (await committed())) return false;
  }
  return true;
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
  /** Optional read-only check of the superseded version on the target deployment. */
  inspectSuperseded?: InspectSupersededVersion;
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
  const current = await productVersionGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current !== input.branch)
    throw new Error(
      `product-version-wrong-branch: releases are named on ${input.branch}, not ${current}`,
    );
  const head = await productVersionGit(root, ['rev-parse', 'HEAD']);
  if (input.expectedHead !== undefined && head !== input.expectedHead)
    throw new Error('product-version-head-moved: the checkout changed after planning');
  const admit = async (sources: readonly string[]) => {
    await input.admitNaming(sources);
    const [branch, sha] = await Promise.all([
      productVersionGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
      productVersionGit(root, ['rev-parse', 'HEAD']),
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
      : await productVersionGit(root, [
          'for-each-ref',
          '--format=%(contents)',
          `refs/tags/${tag}`,
        ]);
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
      await publishProductVersion(root, input.branch, tagged, [tag], { observe: true });
    else if (!input.requirePrepared)
      await publishProductVersion(root, input.branch, tagged, [tag], {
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
    await assertCommittedReleaseContentFits({
      repositoryRoot: root,
      headSha: head,
      unit,
      version,
    });
    await admit([head]);
    await productVersionGit(root, ['tag', '-a', tag, '-m', message, head]);
    await publishProductVersion(root, input.branch, head, [tag]);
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
  const dirty = await productVersionGit(root, ['status', '--porcelain', '--', ...own]);
  if (dirty)
    throw new Error(
      `product-version-files-uncommitted: ${own.join(', ')} have uncommitted changes`,
    );
  const published = (
    await productVersionGit(root, ['tag', '--list', `${unit.tagPrefix}*`])
  )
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
  const { notes: preparedNotes, carriedNotesFrom } = await resolveNextVersionNotes({
    root,
    unit,
    version,
    tag,
    tagged,
    next,
    priorNotes,
    sameDelivery,
    invocationComponents: input.invocationComponents,
    serving: input.serving,
    inspectSuperseded: input.inspectSuperseded,
  });
  const nextManifestText = withVersion(
    await readFile(path.join(root, unit.manifest), 'utf8'),
    version,
    next,
  );
  await assertProductReleaseContentFits({
    repositoryRoot: root,
    headSha: head,
    unit,
    version: next,
    manifestText: nextManifestText,
    changelogText: preparedNotes,
  });
  await admit(await namedSources(root, unit, head, tagged));
  if (await productVersionGit(root, ['status', '--porcelain', '--', ...own]))
    throw new Error(
      `product-version-files-uncommitted: ${own.join(', ')} changed before naming`,
    );
  const writes: [string, string][] = [[changelog, preparedNotes]];
  const [sourceCommit, subject, ...trailer] = (
    await productVersionGit(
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
  const nextSectionNotes = changelogSectionOf(preparedNotes, next)?.notes ?? '';
  const extractedSummary = SYNTHETIC_COMPONENTS_ONLY.test(nextSectionNotes)
    ? null
    : extractChangelogSummary(nextSectionNotes);
  const validSummary =
    extractedSummary !== null &&
    validateChangelogSummary(extractedSummary).status === 'valid'
      ? extractedSummary.replace(/\.$/, '')
      : null;
  const commitMessage = productVersionCommitMessage({
    head,
    subject,
    notesSubject: validSummary ?? leadingNotesItem(nextSectionNotes),
    provenance: trailer.join('\n').trim(),
    unitId: unit.id,
    version: next,
  });
  for (const file of [unit.manifest, ...unit.members]) {
    const absolute = path.join(root, file);
    writes.push([absolute, withVersion(await readFile(absolute, 'utf8'), version, next)]);
  }
  for (const [file, text] of writes) await writeFile(file, text);
  await productVersionGit(root, ['commit', '--quiet', '-m', commitMessage, '--', ...own]);
  const sha = await productVersionGit(root, ['rev-parse', 'HEAD']);
  // The version commit stands on the admitted source; one on a HEAD that moved since is not named.
  const [parent, receiptChanges] = await Promise.all([
    productVersionGit(root, ['rev-parse', `${sha}^1`]),
    productVersionGit(root, [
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
  await productVersionGit(root, [
    'tag',
    '-a',
    nextTag,
    '-m',
    candidateTagMessage(unit, next, input.invocationComponents),
    sha,
  ]);
  await publishProductVersion(root, input.branch, sha, [nextTag]);
  return {
    status: 'bumped',
    version: next,
    tag: nextTag,
    sha,
    previousVersion: version,
    ...(carriedNotesFrom ? { carriedNotesFrom } : {}),
    ...((await holdsOnlyTheWrites(root, head, sha, writes)) ? { namedSource: head } : {}),
  };
}
