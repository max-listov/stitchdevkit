import { DepsConfigRefusal, type ValueSource } from './config-values.ts';

/**
 * Bun's quarantine of fresh versions, `install.minimumReleaseAge` and
 * `install.minimumReleaseAgeExcludes` in `bunfig.toml` (Bun's install and bunfig documentation,
 * checked against `bun install` 1.4.5). `bun install` filters out every version published more
 * recently than the age, so a target `devkit-deps` chose among them would be written into the
 * manifest and then refused by the install; the plan holds such a dependency and names the age.
 *
 * - The age is a number of seconds, or a string: a decimal number of seconds (`1e3`, `+5`, `.5`), or
 *   digits and dots followed by a unit (`90m`, `12 hours`, `1.5h`, `2 weeks`); `0` turns the
 *   quarantine off. A negative or infinite age, and anything else, Bun refuses as an invalid
 *   bunfig. The grammar is Bun's `parse_seconds` (`src/bun_core/fmt.rs` at the commit of Bun
 *   1.4.5), checked form by form against `bun install` by a test.
 * - An exclusion is a package name, exempting every version, or `name@version` with exact
 *   versions joined by `||`, exempting only those.
 * - A version with no `time` in the registry document passes; one whose `time` is not a date is
 *   held.
 * - Under the age Bun takes not simply the newest version old enough: a release followed by the next
 *   sooner than the age (at most seven days) is passed over as unsettled (`chooseByReleaseAge`).
 *   `bun outdated` marks the version it takes under the age with `*`.
 */

const UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3_600,
  hr: 3_600,
  hrs: 3_600,
  hour: 3_600,
  hours: 3_600,
  d: 86_400,
  day: 86_400,
  days: 86_400,
  w: 604_800,
  week: 604_800,
  weeks: 604_800,
};

/** The quarantine one install root's `bunfig.toml` files declare. */
export interface ReleaseAgePolicy {
  readonly minimumSeconds: number;
  /** Where the age was written, as `file (install.minimumReleaseAge)`. */
  readonly source: string;
  readonly excludes: readonly string[];
}

/** A whole string that is a decimal number, as JavaScriptCore's `parseDouble` reads one. */
const DECIMAL_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;
/** Digits and dots, then ASCII whitespace, then a unit, as Bun splits `90m` or `1.5 hours`. */
const NUMBER_WITH_UNIT = /^([\d.]*)[ \t\n\f\r]*([a-z]+)$/u;

/** The seconds a string states, or `null` when Bun's `parse_seconds` would not read it. */
function secondsOfString(value: string): number | null {
  if (DECIMAL_NUMBER.test(value)) return Number(value);
  const match = NUMBER_WITH_UNIT.exec(value);
  const amount = match?.[1] ?? '';
  const factor = UNIT_SECONDS[match?.[2] ?? ''];
  if (factor === undefined || !DECIMAL_NUMBER.test(amount)) return null;
  return Number(amount) * factor;
}

/** The age `value` declares, in seconds, or the refusal Bun answers it with too. */
export function parseMinimumReleaseAge(value: unknown, source: ValueSource): number {
  const seconds =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? secondsOfString(value)
        : null;
  if (seconds !== null && Number.isFinite(seconds) && seconds >= 0) return seconds;
  throw new DepsConfigRefusal(
    `${source.file}: ${source.key} is ${JSON.stringify(value)}, which is not a number of seconds or a number with a unit (90m, 12 hours, 3d, 2 weeks); bun install refuses it as an invalid bunfig too`,
  );
}

/** Whether `excludes` exempts `version` of `packageName` from the age, wholly or by its number. */
function excluded(
  excludes: readonly string[],
  packageName: string,
  version: string | null,
): boolean {
  return excludes.some((entry) => {
    const at = entry.lastIndexOf('@');
    if (at <= 0) return entry === packageName;
    if (entry.slice(0, at) !== packageName) return false;
    return (
      version !== null &&
      entry
        .slice(at + 1)
        .split('||')
        .some((listed) => listed.trim() === version)
    );
  });
}

/** Whether the policy can hold back any version of `packageName`: it reads publish times only then. */
export function releaseAgeApplies(
  policy: ReleaseAgePolicy | null,
  packageName: string,
): policy is ReleaseAgePolicy {
  return (
    policy !== null &&
    policy.minimumSeconds > 0 &&
    !excluded(policy.excludes, packageName, null)
  );
}

/**
 * The publish time of `version` when the policy holds it back at `now`, else `null`: too young,
 * or published at a time that is not a date (`invalid`).
 */
export function heldByReleaseAge(input: {
  readonly policy: ReleaseAgePolicy;
  readonly packageName: string;
  readonly version: string;
  readonly publishedAt: string | undefined;
  readonly now: number;
}): string | null {
  if (excluded(input.policy.excludes, input.packageName, input.version)) return null;
  if (input.publishedAt === undefined) return null;
  const published = Date.parse(input.publishedAt);
  if (Number.isNaN(published)) return `${input.publishedAt} (not a date)`;
  return input.now - published < input.policy.minimumSeconds * 1_000
    ? input.publishedAt
    : null;
}

const SEVEN_DAYS_MS = 7 * 86_400_000;

/** A version Bun passes over although it is old enough, and the newer one that unsettled it. */
export interface UnsettledVersion {
  readonly version: string;
  readonly followedBy: string;
  /** Seconds from `version` to `followedBy`, below the stability window. */
  readonly seconds: number;
}

/** What Bun's stability check takes among versions, newest first, when the age holds some back. */
export type ReleaseAgeChoice =
  | {
      readonly kind: 'chosen';
      readonly version: string;
      readonly unsettled: UnsettledVersion | null;
    }
  | { readonly kind: 'all-held' };

/**
 * The version `bun install` takes among `versions` (newest first) under the policy, as its
 * stability check takes it (`search_version_list` in `src/install/npm.rs` at Bun 1.4.5, measured
 * against `bun install` and `bun update` 1.4.5 by a test).
 *
 * Walking down from the newest, a version too fresh is passed over. The first old enough after one
 * that was passed over is taken only when the version above it came at least the stability window
 * later (the age, at most seven days): releases in quick succession are often fixes of each other,
 * so an unsettled one is passed over too and the walk goes on, remembering it. A version older than
 * the age plus seven days ends the walk at the first unsettled one, or at itself; a version the
 * excludes name is taken at once; a walk that ends without a settled one takes the first unsettled
 * one. A version with no publish time counts as published at the epoch, as Bun reads it.
 */
export function chooseByReleaseAge(input: {
  readonly policy: ReleaseAgePolicy;
  readonly packageName: string;
  readonly versions: readonly string[];
  readonly publishedAt: (version: string) => string | undefined;
  readonly now: number;
}): ReleaseAgeChoice {
  const { policy, packageName, now } = input;
  const ageMs = policy.minimumSeconds * 1_000;
  const windowMs = Math.min(ageMs, SEVEN_DAYS_MS);
  const publishedMs = (version: string) => {
    const published = input.publishedAt(version);
    return published === undefined ? 0 : Date.parse(published);
  };
  let above: { version: string; ms: number } | null = null;
  let first: UnsettledVersion | null = null;
  for (const version of input.versions) {
    if (excluded(policy.excludes, packageName, version))
      return { kind: 'chosen', version, unsettled: null };
    const ms = publishedMs(version);
    const held =
      heldByReleaseAge({
        policy,
        packageName,
        version,
        publishedAt: input.publishedAt(version),
        now,
      }) !== null;
    if (held) {
      above = { version, ms };
      continue;
    }
    if (above === null) return { kind: 'chosen', version, unsettled: null };
    if (ms < now - (ageMs + SEVEN_DAYS_MS))
      return { kind: 'chosen', version: first?.version ?? version, unsettled: null };
    if (above.ms - ms >= windowMs) return { kind: 'chosen', version, unsettled: first };
    first ??= {
      version,
      followedBy: above.version,
      seconds: Math.round((above.ms - ms) / 1_000),
    };
    above = { version, ms };
  }
  return first === null
    ? { kind: 'all-held' }
    : { kind: 'chosen', version: first.version, unsettled: null };
}
