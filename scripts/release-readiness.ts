#!/usr/bin/env bun
import path from 'node:path';
import { commandText, runFiniteCommand } from 'stitchdevkit';
import { cyrillicListLines, splitListLines } from './changelog-lint.ts';
import { type LockfileVersionDrift, lockfileVersionDrift } from './lockfile-versions.ts';
import { publicationIdentityFromDeclaration } from './release-transaction/publication-identity.ts';
import { SHIPPING_PATHS } from './shipping-paths.ts';

/**
 * Refuse a suite whose shipping bytes moved past the version they claim.
 *
 * A whole release once reached `done/` at the version of the release before
 * it: four finished tasks in the tree, no bump, no changelog entry. Publication
 * itself is safe — promotion refuses a tag that already resolves elsewhere — so
 * nothing could have shipped a lie. What was missing is the moment someone
 * learns: the answer arrived only because a human happened to look at
 * `package.json`.
 *
 * The question is asked of git alone, so it holds offline and in a fresh
 * checkout: if the tag for the declared version exists and any shipping file
 * differs from it, this version is already published and the next one is owed.
 * Documentation, backlog and workflow-free changes are not shipping bytes; a
 * repository with no tags has nothing to compare and says so.
 */
const BREAKING_REGISTER = 'packages/sdk/CONSUMER_BREAKING_CHANGES.md';
const DECLARATION_FILE = '.passport.json';
const CHANGELOGS = ['packages/sdk/CHANGELOG.md'];

export interface ReleaseReadiness {
  version: string;
  tag: string;
  /** Absent when this version was never published: nothing to compare against. */
  published: boolean;
  /** Shipping files that differ from the published tag of this same version. */
  movedPaths: string[];
  /** Changelogs that do not yet name the declared version. */
  silentChangelogs: string[];
  /** Why the declaration cannot name this publication's project, when it cannot. */
  unnamedPublication: string | null;
  /**
   * True when the version changes shape for a consumer and the register does
   * not say what they will see.
   */
  unregisteredBreak: boolean;
  /** The previous published version this one is compared against, when there is one. */
  previousVersion: string | null;
  /** Changelogs whose entry for this version is split by blank lines (file, line numbers). */
  splitChangelogs: { file: string; lines: number[] }[];
  /** Changelogs whose entry for this version carries Cyrillic text (file, line numbers). */
  cyrillicChangelogs: { file: string; lines: number[] }[];
  /** Workspace versions in `bun.lock` that disagree with their manifests. */
  lockfileDrift: LockfileVersionDrift[];
}

/**
 * Whether a consumer has to do something, decided from the two versions alone.
 *
 * A patch changes bytes; a minor or major changes what a consumer meets. The
 * register exists so that every such change names the text they will read — and
 * nothing made anyone write it. It had been silent for sixty-odd minors when
 * the loudest break this package ever shipped went in, and the row was added by
 * hand because somebody happened to look.
 */
export function breaksConsumers(previous: string, next: string): boolean {
  const [previousMajor = '', previousMinor = ''] = previous.split('.');
  const [nextMajor = '', nextMinor = ''] = next.split('.');
  return previousMajor !== nextMajor || previousMinor !== nextMinor;
}

/** The newest version the register speaks about, or nothing when it speaks of none. */
export function registeredVersions(register: string): string[] {
  return [...register.matchAll(/^## [\d.]+ → ([\d.]+)$/gm)].map(
    (match) => match[1] ?? '',
  );
}

/** Git answers about tags and paths in well under this; a repository that makes it slower is not asked. */
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_OUTPUT_BYTES = 16 * 1_048_576;

export async function git(
  root: string,
  args: string[],
): Promise<{ ok: boolean; out: string }> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: GIT_MAX_OUTPUT_BYTES } },
    timeoutMs: GIT_TIMEOUT_MS,
  });
  return {
    ok: result.exitCode === 0,
    out: commandText(result, 'stdout', { trim: true, invalid: 'replace' }),
  };
}

export async function inspectReleaseReadiness(root: string): Promise<ReleaseReadiness> {
  const version: string = (await Bun.file(path.join(root, 'package.json')).json())
    .version;
  const tag = `v${version}`;
  /*
   * A version that names nothing is half a bump. The entry is asked for while
   * the reason is still fresh, not at release time from a diff.
   */
  const silentChangelogs: string[] = [];
  const splitChangelogs: ReleaseReadiness['splitChangelogs'] = [];
  const cyrillicChangelogs: ReleaseReadiness['cyrillicChangelogs'] = [];
  for (const changelog of CHANGELOGS) {
    const source = await Bun.file(path.join(root, changelog)).text();
    if (!source.includes(`## ${version} `)) silentChangelogs.push(changelog);
    const lines = splitListLines(source, version);
    if (lines.length > 0) splitChangelogs.push({ file: changelog, lines });
    const cyrillic = cyrillicListLines(source, version);
    if (cyrillic.length > 0)
      cyrillicChangelogs.push({ file: changelog, lines: cyrillic });
  }
  const lockfileDrift = await lockfileVersionDrift(root);
  /*
   * The register is asked about only when the version changes shape, and it is
   * asked against the last version this repository actually published — not
   * against a guess about what came before.
   */
  const published = await git(root, ['tag', '--list', 'v*', '--sort=-v:refname']);
  const previousVersion =
    published.out
      .split('\n')
      .map((line) => line.trim().replace(/^v/, ''))
      .find((candidate) => candidate !== '' && candidate !== version) ?? null;
  // tolerates: a register that cannot be read lists no version, so a breaking release is reported as unregistered, never passed.
  const register = await Bun.file(path.join(root, BREAKING_REGISTER))
    .text()
    .catch(() => '');
  const unregisteredBreak =
    previousVersion !== null &&
    breaksConsumers(previousVersion, version) &&
    !registeredVersions(register).includes(version);

  /*
   * The declaration is asked here, early, for the fact the release depends on.
   * It answers two steps away otherwise: `identity.project` went missing from
   * this repository's own declaration and the first thing to say so was five
   * ledger tests deep in the suite, none of which named the field or the file.
   * A gate that already reads this version's paperwork is the cheap place to ask.
   */
  let unnamedPublication: string | null = null;
  try {
    await publicationIdentityFromDeclaration(root);
  } catch (error) {
    unnamedPublication = error instanceof Error ? error.message : String(error);
  }

  const tagged = await git(root, ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]);
  if (!tagged.ok) {
    return {
      version,
      tag,
      published: false,
      movedPaths: [],
      silentChangelogs,
      unnamedPublication,
      unregisteredBreak,
      previousVersion,
      splitChangelogs,
      cyrillicChangelogs,
      lockfileDrift,
    };
  }
  const changed = await git(root, [
    'diff',
    '--name-only',
    tagged.out,
    '--',
    ...SHIPPING_PATHS,
  ]);
  if (!changed.ok) {
    throw new Error(`Cannot compare the working tree against ${tag}`);
  }
  return {
    version,
    tag,
    published: true,
    movedPaths: changed.out.split('\n').filter(Boolean),
    silentChangelogs,
    unnamedPublication,
    unregisteredBreak,
    previousVersion,
    splitChangelogs,
    cyrillicChangelogs,
    lockfileDrift,
  };
}

export function releaseReadinessFailed(readiness: ReleaseReadiness): boolean {
  if (readiness.unnamedPublication !== null) return true;
  if (readiness.unregisteredBreak) return true;
  if (
    readiness.splitChangelogs.length > 0 ||
    readiness.cyrillicChangelogs.length > 0 ||
    readiness.lockfileDrift.length > 0
  ) {
    return true;
  }
  return readiness.published
    ? readiness.movedPaths.length > 0
    : readiness.silentChangelogs.length > 0;
}

/**
 * Every refusal that applies, not the first one noticed.
 *
 * These are two different sentences about one version — that it says nothing
 * about itself, and that it says nothing to the consumers whose shape it
 * changes — and returning early on either hid the other from the person about
 * to fix both.
 */
export function describeReleaseReadiness(readiness: ReleaseReadiness): string[] {
  const refusals: string[][] = [];
  if (readiness.unnamedPublication !== null) {
    refusals.push([
      'this repository cannot say which project its publication belongs to:',
      `  ${readiness.unnamedPublication}`,
      `\n❌ the answer lives in ${DECLARATION_FILE}, and a release reports itself under a product. Asked here rather than in the suite, because when the field went missing the first thing to notice was five ledger tests that named neither the field nor the file.`,
    ]);
  }
  if (readiness.unregisteredBreak) {
    refusals.push([
      `${readiness.previousVersion} → ${readiness.version} changes what a consumer meets, and ${BREAKING_REGISTER} does not mention it:`,
      '\n❌ that document exists because every break must be loud, and it names the text a consumer will see. It had been silent for sixty-odd minor versions before somebody happened to look. Add the row while you still know what they will read.',
    ]);
  }
  if (readiness.splitChangelogs.length > 0) {
    refusals.push([
      `the ${readiness.version} changelog entry is split into several lists by blank lines:`,
      ...readiness.splitChangelogs.map(
        (item) => `  ${item.file}: blank line(s) at ${item.lines.join(', ')}`,
      ),
      '\n❌ rule changelog-one-list: one version is one continuous list of bullets. Delete the blank lines between the bullets (a blank line after the heading and one before the next heading are fine).',
    ]);
  }
  if (readiness.cyrillicChangelogs.length > 0) {
    refusals.push([
      `the ${readiness.version} changelog entry carries Cyrillic text:`,
      ...readiness.cyrillicChangelogs.map(
        (item) => `  ${item.file}: line(s) ${item.lines.join(', ')}`,
      ),
      '\n❌ rule changelog-english: the changelog is written in English, and the entry becomes the release notes a consumer reads. Write the entry in English.',
    ]);
  }
  if (readiness.lockfileDrift.length > 0) {
    refusals.push([
      'bun.lock records workspace versions that differ from the manifests:',
      ...readiness.lockfileDrift.map(
        (item) =>
          `  ${item.workspace}: package.json ${item.manifest}, bun.lock ${item.lock ?? 'missing'}`,
      ),
      '\n❌ rule bump-regenerates-lockfile: bun.lock is derived from the manifests and `bun install --frozen-lockfile` does not notice a stale workspace version. Run `bun install` in the bump step and keep bun.lock in the bump commit.',
    ]);
  }
  if (!readiness.published && readiness.silentChangelogs.length > 0) {
    refusals.push([
      `${readiness.version} is unpublished and named by no changelog:`,
      ...readiness.silentChangelogs.map((file) => `  ${file}`),
      `\n❌ a version that says nothing about itself is half a bump. Add the ${readiness.version} entry while the reason is still fresh.`,
    ]);
  }
  if (readiness.published && readiness.movedPaths.length > 0) {
    refusals.push([
      `${readiness.movedPaths.length} shipping file(s) changed since ${readiness.tag}, which is already published:`,
      ...readiness.movedPaths.slice(0, 10).map((file) => `  ${file}`),
      ...(readiness.movedPaths.length > 10
        ? [`  … and ${readiness.movedPaths.length - 10} more`]
        : []),
      `\n❌ version ${readiness.version} names bytes that are no longer these. Bump the lockstep version and add its changelog entry before the next release.`,
    ]);
  }
  if (refusals.length > 0) return refusals.flat();
  return readiness.published
    ? [`✓ release readiness: shipping bytes equal ${readiness.tag}`]
    : [`✓ release readiness: ${readiness.version} is unpublished and described`];
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, '..');
  const readiness = await inspectReleaseReadiness(root);
  const lines = describeReleaseReadiness(readiness);
  const failed = releaseReadinessFailed(readiness);
  for (const line of lines) (failed ? console.error : console.log)(line);
  process.exit(failed ? 1 : 0);
}
