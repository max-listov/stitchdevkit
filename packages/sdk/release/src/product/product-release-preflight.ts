import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { REPOSITORY_CONTENT_MAX_BYTES } from '../engine/command.ts';
import {
  CHANGELOG_SUMMARY_REQUEST,
  MULTIPLE_SUMMARY_PARAGRAPHS_MESSAGE,
  splitLeadingChangelogSummary,
  validateChangelogSummary,
} from '../release/changelog-summary.ts';
import { computeReleaseIdentity } from '../release/identity.ts';
import { type ReleaseUnit, ReleaseUnitSchema } from '../release/unit-contract.ts';
import {
  canCarryVersionNotes,
  changelogSectionOf,
  hasUnreleasedNotes,
  productReleaseNotes,
  releaseNotesMissing,
  returnedVersionNotes,
} from './product-changelog.ts';
import {
  assertProductImpact,
  type ProductRelease,
  ProductReleaseImpactSchema,
  ProductReleaseSchema,
} from './product-release-contract.ts';
import {
  assertSameProductRelease,
  readProductReleaseRegistry,
} from './product-release-registry.ts';
import {
  compareProductVersions,
  ProductVersionSchema,
  parseProductVersion,
  productVersionStrategyKey,
} from './product-version.ts';

const ManifestSchema = z.object({
  version: ProductVersionSchema,
  release: ProductReleaseImpactSchema,
});
const MemberSchema = z.object({ version: ProductVersionSchema });

function parseProductManifest(
  rawText: string,
  manifestFile: string,
): z.infer<typeof ManifestSchema> {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (error) {
    throw new CodedError(
      'product-manifest-invalid',
      `product-manifest-invalid: ${manifestFile} is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  if (
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    Reflect.get(raw, 'release') === undefined
  ) {
    throw new CodedError(
      'product-manifest-release-missing',
      `product-manifest-release-missing: ${manifestFile} is missing the required "release" field (add e.g. "release": { "kind": "patch", "audience": [], "migration": "" })`,
    );
  }
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message,
      )
      .join('; ');
    throw new CodedError(
      'product-manifest-invalid',
      `product-manifest-invalid: ${manifestFile}: ${issues}`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}

/** Read the product name from committed bytes, never the publisher's working tree. */
export async function readProductReleaseSource(input: {
  repositoryRoot: string;
  sha: string;
  unit: ReleaseUnit;
}) {
  const unit = ReleaseUnitSchema.parse(input.unit);
  const sha = GitShaSchema.parse(input.sha);
  const manifest = parseProductManifest(
    (await git(input.repositoryRoot, ['show', `${sha}:${unit.manifest}`])).out,
    unit.manifest,
  );
  parseProductVersion(manifest.version, unit.versionStrategy);
  const tag = `${unit.tagPrefix}${manifest.version}`;
  await git(input.repositoryRoot, ['check-ref-format', `refs/tags/${tag}`]);
  return { manifest, tag };
}

export async function assertProductReleaseTag(
  root: string,
  release: { tag: string; identity: { sha: string } },
): Promise<void> {
  const tagged = await git(root, [
    'rev-parse',
    '--verify',
    `refs/tags/${release.tag}^{commit}`,
  ]);
  if (tagged.out.trim() !== release.identity.sha)
    throw new Error('product-tag-source-mismatch');
}

async function git(root: string, args: string[]): Promise<{ code: number; out: string }> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES } },
    timeoutMs: 8000,
  });
  if (result.exitCode !== 0) {
    const how =
      result.exitCode === null
        ? `terminated by ${result.signal}`
        : `exit ${result.exitCode}`;
    throw new Error(
      `product-source-unavailable: ${args[0]}: ${how}: ${commandText(result, 'stderr', { trim: true })}`,
    );
  }
  return { code: result.exitCode, out: commandText(result, 'stdout', { trim: false }) };
}

/** A git answer read by its exit code; a git that did not exit is a failure, not an answer. */
async function gitExit(
  root: string,
  args: string[],
): Promise<{ code: number; out: string }> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES } },
    timeoutMs: 8000,
  });
  if (result.exitCode === null)
    throw new Error(
      `product-source-unavailable: ${args[0]}: terminated by ${result.signal}: ${commandText(result, 'stderr', { trim: true })}`,
    );
  return { code: result.exitCode, out: commandText(result, 'stdout', { trim: true }) };
}

/**
 * Whether a candidate can still use the tag's commit. The node judges the advertised branch
 * before importing refs. The local check also sees uncommitted and untracked delivery files.
 */
export async function deliversTagged(
  root: string,
  unit: ReleaseUnit,
  version: string,
  tagged: string,
  source: { sha: string } | { treeChangelog: string },
): Promise<boolean> {
  const sha = 'sha' in source ? source.sha : undefined;
  if (sha === tagged) return true;
  const ancestor = await gitExit(root, [
    'merge-base',
    '--is-ancestor',
    tagged,
    sha ?? 'HEAD',
  ]);
  if (ancestor.code === 1) return false;
  if (ancestor.code !== 0)
    throw new Error(`product-source-unavailable: merge-base: exit ${ancestor.code}`);
  const delivery = [...new Set([...unit.shippingPaths, unit.manifest, ...unit.members])];
  const changed = await gitExit(root, [
    'diff',
    '--quiet',
    tagged,
    ...(sha ? [sha] : []),
    '--',
    ...delivery,
  ]);
  if (changed.code !== 0 && changed.code !== 1)
    throw new Error(`product-source-unavailable: diff: exit ${changed.code}`);
  if (changed.code === 1) return false;
  if ('treeChangelog' in source) {
    const untracked = await git(root, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '--',
      ...delivery,
    ]);
    if (untracked.out) return false;
  }
  if (!unit.versionStrategy) return true;
  const changelog =
    'treeChangelog' in source
      ? source.treeChangelog
      : (await git(root, ['show', `${source.sha}:${unit.changelog}`])).out;
  if (!hasUnreleasedNotes(changelog)) return true;
  const prior = (await git(root, ['show', `${tagged}:${unit.changelog}`])).out;
  return !returnedVersionNotes(prior, changelog, version);
}

/**
 * What a deploy asks of the product name that the tree already shows: a version the unit's
 * strategy reads, members on the same version and release notes for it. Read from the working
 * tree, so `release:check` finds it before a commit exists; the deploy judges the committed bytes.
 *
 * A calendar version that already has its tag is named: its notes are in the tagged commit, and a
 * delivery that changed since then takes the next number, whose notes naming reads from
 * `## Unreleased`. That is what the tree must then hold — the refusal naming would give, before a
 * gate is spent on a tree that cannot be named. The tree has no component selection, so the whole
 * `## Unreleased` section is judged; naming judges the parts of the components it delivers.
 */
function assertTreeSectionSummary(
  unit: ReleaseUnit,
  sectionLabel: string,
  notes: string,
): void {
  const policy = unit.summaryPolicy ?? 'required';
  const split = splitLeadingChangelogSummary(notes);
  if (split.summary !== null) {
    const validated = validateChangelogSummary(split.summary);
    if (validated.status === 'invalid') {
      throw new CodedError(
        'release-content-summary-invalid',
        `release-content-summary-invalid: ${unit.id} ${sectionLabel}: ${validated.code}: ${validated.message}`,
      );
    }
    if (policy === 'required' && split.hasExtraLeadingParagraph) {
      throw new CodedError(
        'release-content-summary-invalid',
        `release-content-summary-invalid: ${unit.id} ${sectionLabel}: ${MULTIPLE_SUMMARY_PARAGRAPHS_MESSAGE}`,
      );
    }
    return;
  }
  if (policy === 'required') {
    throw new CodedError(
      'release-content-summary-missing',
      `release-content-summary-missing: ${unit.id} ${sectionLabel}: add a ${CHANGELOG_SUMMARY_REQUEST} directly under ## ${sectionLabel} before headings or bullet lists (or set unit.summaryPolicy to 'optional')`,
    );
  }
}

export async function assertProductReleaseTreeReady(input: {
  root: string;
  unit: ReleaseUnit;
}): Promise<{
  version: string;
  notes: 'version' | 'unreleased' | 'tagged' | 'superseded';
}> {
  const unit = ReleaseUnitSchema.parse(input.unit);
  const read = (file: string) => Bun.file(path.join(input.root, file)).text();
  const manifest = parseProductManifest(await read(unit.manifest), unit.manifest);
  parseProductVersion(manifest.version, unit.versionStrategy);
  for (const member of unit.members) {
    if (MemberSchema.parse(JSON.parse(await read(member))).version !== manifest.version)
      throw new Error(`product-lockstep-version-mismatch: ${member}`);
  }
  const changelog = await read(unit.changelog);
  const tag = `${unit.tagPrefix}${manifest.version}`;
  /* `--verify --quiet` answers 1 for an absent tag and 128 outside a repository: both are untagged. */
  const tagged = unit.versionStrategy
    ? await gitExit(input.root, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/tags/${tag}^{commit}`,
      ])
    : null;
  if (tagged && tagged.code !== 0 && tagged.code !== 1 && tagged.code !== 128)
    throw new Error(`product-source-unavailable: rev-parse: exit ${tagged.code}`);
  if (tagged?.code !== 0 || !tagged.out) {
    const notes = productReleaseNotes(changelog, manifest.version);
    assertTreeSectionSummary(unit, manifest.version, notes);
    return { version: manifest.version, notes: 'version' };
  }
  if (
    await deliversTagged(input.root, unit, manifest.version, tagged.out, {
      treeChangelog: changelog,
    })
  )
    return { version: manifest.version, notes: 'tagged' };
  if (!hasUnreleasedNotes(changelog)) {
    if (canCarryVersionNotes(changelog, manifest.version))
      return { version: manifest.version, notes: 'superseded' };
    throw releaseNotesMissing({
      next: `the version after ${manifest.version}`,
      changelogFile: unit.changelog,
      changelog,
      superseded: {
        version: manifest.version,
        tag,
        sha: tagged.out,
        serving: { relation: 'unknown' },
      },
      by: 'check',
    });
  }
  const unreleasedNotes = changelogSectionOf(changelog, 'Unreleased')?.notes;
  if (unreleasedNotes !== undefined) {
    assertTreeSectionSummary(unit, 'Unreleased', unreleasedNotes);
  }
  return { version: manifest.version, notes: 'unreleased' };
}

export async function readProductReleaseCandidate(input: {
  repositoryRoot: string;
  sha: string;
  unit: ReleaseUnit;
  buildInputIds: string[];
  buildInputFingerprints: Record<string, string>;
}): Promise<ProductRelease> {
  const unit = ReleaseUnitSchema.parse(input.unit);
  const sha = GitShaSchema.parse(input.sha);
  const read = async (file: string) =>
    (await git(input.repositoryRoot, ['show', `${sha}:${file}`])).out;
  const { manifest, tag } = await readProductReleaseSource(input);
  for (const member of unit.members) {
    if (MemberSchema.parse(JSON.parse(await read(member))).version !== manifest.version)
      throw new Error(`product-lockstep-version-mismatch: ${member}`);
  }
  const notes = productReleaseNotes(await read(unit.changelog), manifest.version);
  const expected = z
    .array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/))
    .refine((ids) => new Set(ids).size === ids.length)
    .parse(input.buildInputIds)
    .sort();
  if (
    canonicalJson(Object.keys(input.buildInputFingerprints).sort()) !==
    canonicalJson(expected)
  )
    throw new Error('product-build-inputs-must-match-declaration');
  for (const digest of Object.values(input.buildInputFingerprints))
    Sha256HexSchema.parse(digest);
  const paths = [
    ...new Set([...unit.shippingPaths, unit.manifest, ...unit.members]),
  ].sort();
  const trees = await Promise.all(
    paths.map(async (file) => {
      const tree = (
        await git(input.repositoryRoot, ['ls-tree', '-r', sha, '--', `:(literal)${file}`])
      ).out;
      if (!tree) throw new Error(`product-shipping-path-missing: ${file}`);
      return [file, tree];
    }),
  );
  return ProductReleaseSchema.parse({
    schema: 'product-release/v1',
    unit,
    version: manifest.version,
    tag,
    identity: computeReleaseIdentity({
      sha,
      buildInputFingerprints: input.buildInputFingerprints,
    }),
    shippingDigest: canonicalDigest({
      trees,
      unit,
      buildInputs: input.buildInputFingerprints,
    }),
    notes,
    impact: manifest.release,
  });
}

export async function inspectProductRelease(
  input: Parameters<typeof readProductReleaseCandidate>[0] & { registryFile: string },
): Promise<
  | { status: 'ready' | 'retry' | 'unchanged'; release: ProductRelease }
  | { status: 'unknown' | 'refused'; reason: string }
> {
  const registry = await readProductReleaseRegistry(input.registryFile);
  if (registry.status === 'unknown') return registry;
  try {
    const release = await readProductReleaseCandidate(input);
    const own = registry.publications.filter(
      (entry) => entry.release.unit.id === release.unit.id,
    );
    const existing = own.find((entry) => entry.release.version === release.version);
    if (existing) {
      if (
        existing.release.identity.sha !== release.identity.sha &&
        existing.release.shippingDigest === release.shippingDigest &&
        existing.release.notes === release.notes
      ) {
        await assertProductReleaseTag(input.repositoryRoot, existing.release);
        return { status: 'unchanged', release: existing.release };
      }
      assertSameProductRelease(existing.release, release);
      const tagged = (
        await git(input.repositoryRoot, ['tag', '--list', release.tag])
      ).out.trim();
      if (tagged) await assertProductReleaseTag(input.repositoryRoot, release);
      return { status: 'retry', release };
    }
    const tagged = (
      await git(input.repositoryRoot, ['tag', '--list', release.tag])
    ).out.trim();
    if (tagged) await assertProductReleaseTag(input.repositoryRoot, release);
    if (
      own.some(
        (entry) =>
          productVersionStrategyKey(entry.release.unit.versionStrategy) !==
          productVersionStrategyKey(release.unit.versionStrategy),
      )
    ) {
      throw new Error('product-version-strategy-conflict');
    }
    const previous = own.sort((a, b) =>
      compareProductVersions(
        b.release.version,
        a.release.version,
        release.unit.versionStrategy,
      ),
    )[0];
    if (previous) assertProductImpact(previous.release.version, release);
    return { status: 'ready', release };
  } catch (error) {
    return {
      status: 'refused',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
