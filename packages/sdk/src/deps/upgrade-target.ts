import { compareSemanticVersions, SemanticVersionSchema } from '../semantic-version.ts';
import type { ReleaseAgeChoice } from './release-age.ts';
import type { RegistryPackageMetadata } from './stable-registry.ts';

/**
 * Which version a dependency moves to, after the manner of Renovate:
 *
 * 1. The candidates are the published versions that are not deprecated and are stable — or, when
 *    the current version is itself a prerelease, prereleases of that same `major.minor.patch`.
 * 2. While the current version is not above `dist-tags.latest`, no candidate above `latest`
 *    counts, whatever `latest` is: the tag is the publisher's word for the release, and a higher
 *    version under another tag is not one — not when `latest` is deprecated, nor when it is a
 *    prerelease.
 * 3. A candidate `bun install` would hold back as too fresh (`install.minimumReleaseAge`) does not
 *    count either: the install would refuse it. Under that age the target is the one Bun's
 *    stability check takes among the candidates and the current version (`chooseByReleaseAge`), so
 *    a release followed too soon by the next is passed over as `bun update` passes it over, and a
 *    check that comes back to the current version keeps the dependency there.
 * 4. The target is the highest candidate strictly above the current version. With none, the
 *    dependency stays where it is, and the decision says why.
 */

type UpgradeDecision =
  | {
      readonly kind: 'upgrade';
      readonly version: string;
      /** Highest newer stable version excluded by `maxMajor`, when a major cap held it back. */
      readonly cappedLatest?: string;
    }
  /** The current version is the `latest` release: nothing to do and nothing to report. */
  | { readonly kind: 'up-to-date' }
  /** Nothing above the current version qualifies although it is not the `latest` release. */
  | {
      readonly kind: 'stay';
      readonly reason: string;
      /** Highest newer stable version excluded by `maxMajor`, when a major cap held it back. */
      readonly cappedLatest?: string;
    }
  /** The metadata held only `latest`, and `latest` is not above the current version. */
  | { readonly kind: 'needs-full-metadata' };

/** The versions `bun install` holds back as too fresh, and how to name the rule. */
export interface FreshVersionQuarantine {
  /** The publish time of a version held back, else `null`. */
  readonly held: (version: string) => string | null;
  /** The rule, as `install.minimumReleaseAge 259200 s (…/bunfig.toml)`. */
  readonly rule: string;
  /** What `bun install` takes among versions, newest first, by its stability check. */
  readonly choose: (versions: readonly string[]) => ReleaseAgeChoice;
}

function isValidVersion(version: string): boolean {
  return SemanticVersionSchema.safeParse(version).success;
}

function coreOf(version: string): string {
  return version.split('+')[0]?.split('-')[0] ?? version;
}

function majorOf(version: string): number {
  return Number(coreOf(version).split('.')[0]);
}

function isPrerelease(version: string): boolean {
  return version.split('+')[0]?.includes('-') ?? false;
}

function isDeprecated(metadata: RegistryPackageMetadata, version: string): boolean {
  const deprecated = metadata.versions?.[version]?.deprecated;
  return typeof deprecated === 'string' && deprecated.trim().length > 0;
}

/** The `latest` tag when it names a version, whatever that version is, else `null`. */
function taggedLatest(metadata: RegistryPackageMetadata): string | null {
  const latest = metadata['dist-tags']?.latest;
  return latest !== undefined && isValidVersion(latest) ? latest : null;
}

/** Whether `latest` is a release a dependency may rest at: stable, published, not deprecated. */
function isUsableRelease(metadata: RegistryPackageMetadata, latest: string): boolean {
  return (
    !isPrerelease(latest) &&
    metadata.versions !== undefined &&
    Object.hasOwn(metadata.versions, latest) &&
    !isDeprecated(metadata, latest)
  );
}

/** Why nothing above `current` qualifies, from what `latest` is. */
function stayReason(metadata: RegistryPackageMetadata, current: string): string {
  const tag = metadata['dist-tags']?.latest;
  const why =
    tag === undefined
      ? 'the registry names no latest release'
      : isDeprecated(metadata, tag)
        ? `latest ${tag} is deprecated`
        : isValidVersion(tag) && isPrerelease(tag)
          ? `latest ${tag} is a prerelease`
          : `latest is ${tag}`;
  return `no stable, non-deprecated version above ${current} (${why})`;
}

/**
 * The decision among the candidates old enough (`eligible`, newest first): the highest, or under a
 * quarantine that holds some of `window` back, the one Bun's stability check takes among `window`
 * and the current version; `null` when none is taken.
 */
function settledChoice(
  input: {
    readonly current: string;
    readonly metadata: RegistryPackageMetadata;
    readonly quarantine?: FreshVersionQuarantine;
  },
  eligible: readonly string[],
  window: readonly string[],
): UpgradeDecision | null {
  const newest = eligible[0];
  if (newest === undefined) return null;
  if (input.quarantine === undefined || window.length === eligible.length)
    return { kind: 'upgrade', version: newest };
  const { current, metadata } = input;
  const atCurrent =
    Object.hasOwn(metadata.versions ?? {}, current) && !isDeprecated(metadata, current);
  const choice = input.quarantine.choose(atCurrent ? [...window, current] : window);
  if (choice.kind === 'chosen' && compareSemanticVersions(choice.version, current) > 0)
    return { kind: 'upgrade', version: choice.version };
  const unsettled = choice.kind === 'chosen' ? choice.unsettled : null;
  if (unsettled === null) return null;
  return {
    kind: 'stay',
    reason: `bun install keeps ${current} under ${input.quarantine.rule}: ${unsettled.version} was followed by ${unsettled.followedBy} ${unsettled.seconds} s later, within its stability window, so it is passed over as unsettled`,
  };
}

/** Decide the version a dependency at `current` moves to, from its registry `metadata`. */
export function chooseUpgradeTarget(input: {
  readonly current: string;
  readonly metadata: RegistryPackageMetadata;
  readonly quarantine?: FreshVersionQuarantine;
  /** Optional upper bound on the major version (e.g. keeping a CLI on its paired client's major). */
  readonly maxMajor?: number;
}): UpgradeDecision {
  const { current, metadata, maxMajor } = input;
  const latest = taggedLatest(metadata);
  const ceiling =
    latest !== null && compareSemanticVersions(current, latest) <= 0 ? latest : null;
  const eligible: string[] = [];
  /** Every candidate, too fresh or not: the stability check reads the gaps between them. */
  const window: string[] = [];
  let freshest: { version: string; publishedAt: string } | null = null;
  let cappedLatest: string | null = null;
  for (const version of Object.keys(metadata.versions ?? {})) {
    if (!isValidVersion(version) || isDeprecated(metadata, version)) continue;
    if (
      isPrerelease(version) &&
      !(isPrerelease(current) && coreOf(version) === coreOf(current))
    )
      continue;
    if (compareSemanticVersions(version, current) <= 0) continue;
    if (ceiling !== null && compareSemanticVersions(version, ceiling) > 0) continue;
    if (maxMajor !== undefined && majorOf(version) > maxMajor) {
      if (cappedLatest === null || compareSemanticVersions(version, cappedLatest) > 0) {
        cappedLatest = version;
      }
      continue;
    }
    window.push(version);
    const publishedAt = input.quarantine?.held(version) ?? null;
    if (publishedAt !== null) {
      if (freshest === null || compareSemanticVersions(version, freshest.version) > 0)
        freshest = { version, publishedAt };
      continue;
    }
    eligible.push(version);
  }
  const newestFirst = (left: string, right: string) =>
    compareSemanticVersions(right, left);
  const settled = settledChoice(
    input,
    eligible.sort(newestFirst),
    window.sort(newestFirst),
  );
  if (settled !== null) {
    if (settled.kind === 'upgrade' && cappedLatest !== null) {
      return { ...settled, cappedLatest };
    }
    return settled;
  }
  if (freshest !== null && input.quarantine !== undefined)
    return {
      kind: 'stay',
      reason: `no version above ${current} is old enough for ${input.quarantine.rule}: ${freshest.version} was published ${freshest.publishedAt}`,
    };
  if (cappedLatest !== null) {
    if (metadata.complete === false) return { kind: 'needs-full-metadata' };
    return {
      kind: 'stay',
      reason: `no stable, non-deprecated version above ${current} within major ${maxMajor} (latest is ${cappedLatest})`,
      cappedLatest,
    };
  }
  if (latest !== null && ceiling !== null && isUsableRelease(metadata, latest))
    return { kind: 'up-to-date' };
  if (metadata.complete === false) return { kind: 'needs-full-metadata' };
  return { kind: 'stay', reason: stayReason(metadata, current) };
}
