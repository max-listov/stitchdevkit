import { z } from 'zod';
import {
  consumerOriginProfilePath,
  readConsumerOriginProfile,
} from '../../../src/consumer-update/origin-profile.ts';
import { writeConsumerOriginProfile } from '../../../src/consumer-update/origin-profile-write.ts';
import { readReleaseOrigin } from '../../../src/release-origin-read.ts';
import {
  describeOriginFreshness,
  type OriginFreshness,
  OriginFreshnessSchema,
  readOriginFreshness,
} from '../../../src/release-origin-replica.ts';
import { compareSemanticVersions } from '../../../src/semantic-version.ts';

/**
 * Whether this machine is bound to the authority, said out loud.
 *
 * The signed origin is the declared canonical source and the mirror is declared
 * a witness — but measured across a fleet, the profile that binds a machine to
 * an origin was installed on no machine at all, so every consumer resolved from
 * the mirror by default. Nothing was broken and nothing said anything: the only
 * place the truth surfaced was a single consumer's receipt, after the fact.
 *
 * So installation reports it every time, bound or not. An unbound machine is a
 * legitimate state — a workstation, a machine with no replica — and the point
 * is that it stops being an invisible one.
 */
export const OriginBindingSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('unbound'),
    profilePath: z.string().min(1),
    /* What answers instead, so the reader does not have to infer it. */
    resolvesFrom: z.literal('public-mirror'),
  }),
  z.strictObject({
    status: z.literal('bound'),
    profilePath: z.string().min(1),
    originRoot: z.string().min(1),
    resolvesFrom: z.literal('signed-origin'),
    /**
     * What that origin currently offers, so a replica frozen a year ago names
     * itself instead of looking like a working one. `null` when the origin is
     * present but its channel head cannot be read or verified.
     */
    channelVersion: z.string().nullable(),
    /**
     * How far behind the store is, taken from what the key already signed:
     * the channel revision and the head's `changedAt`. `null` when the store
     * cannot be read at all, which the `channelVersion` above already says.
     */
    freshness: OriginFreshnessSchema.nullable(),
  }),
  z.strictObject({
    status: z.literal('unreadable'),
    profilePath: z.string().min(1),
    detail: z.string().min(1),
    resolvesFrom: z.literal('nothing'),
  }),
]);
export type OriginBinding = z.infer<typeof OriginBindingSchema>;

/**
 * The half of the sentence a stale copy needs, appended only when it applies.
 *
 * Hoisted out of the sentence builder on purpose: a comment this long inside a
 * function body lands in the coverage denominator against the block above it.
 */
function describeBindingFreshness(freshness: OriginFreshness | null): string {
  if (freshness === null || freshness.status !== 'readable') return '';
  const role = freshness.role === 'replica' ? 'replica' : 'source store';
  return freshness.stale
    ? ` — ${role} revision ${freshness.revision}, head unchanged since ${freshness.changedAt}, which looks abandoned`
    : ` — ${role} revision ${freshness.revision}`;
}

interface OriginBindingWhere {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  targetRoot?: string;
  now?: Date;
  signal?: AbortSignal;
}

/** Read the binding without changing it. */
export async function describeOriginBinding(
  input: OriginBindingWhere = {},
): Promise<OriginBinding> {
  input.signal?.throwIfAborted();
  const outcome = await readConsumerOriginProfile(input);
  if (outcome.status === 'missing') {
    return OriginBindingSchema.parse({
      status: 'unbound',
      profilePath: outcome.profilePath,
      resolvesFrom: 'public-mirror',
    });
  }
  if (outcome.status === 'corrupt') {
    return OriginBindingSchema.parse({
      status: 'unreadable',
      profilePath: outcome.profilePath,
      detail: outcome.detail,
      resolvesFrom: 'nothing',
    });
  }
  // tolerates: an origin that cannot be read; the binding report shows no channel version (null), which decides nothing.
  const head = await readReleaseOrigin({
    originRoot: outcome.profile.originRoot,
    publicKeyPem: outcome.publicKeyPem,
    ...(input.signal ? { signal: input.signal } : {}),
  }).catch((error: unknown) => {
    if (input.signal?.aborted) throw error;
    return null;
  });
  /* The freshness read answers `unreadable` itself; it does not throw. */
  const freshness = await readOriginFreshness({
    originRoot: outcome.profile.originRoot,
    publicKeyPem: outcome.publicKeyPem,
    ...(input.now ? { now: input.now } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  input.signal?.throwIfAborted();
  return OriginBindingSchema.parse({
    status: 'bound',
    profilePath: consumerOriginProfilePath(input),
    originRoot: outcome.profile.originRoot,
    resolvesFrom: 'signed-origin',
    channelVersion: head?.status === 'ok' ? head.manifest.version : null,
    freshness,
  });
}

/**
 * Bind the machine, then report the binding the same way a read would.
 *
 * A binding is refused when the store offers a version older than the one this
 * machine is installing. That is not a hypothetical: a store on a live node was
 * structurally complete, honestly signed by the right key, and named a version
 * twenty-eight minors behind what the node was running. Binding to it would
 * have been accepted by every check there was, and every consumer on that
 * machine would then have resolved a year-old release as authority — correctly,
 * which is what makes it dangerous rather than merely wrong.
 *
 * The comparison is against what is being installed rather than against a
 * declared threshold because the installed version is a fact the machine
 * already has, needs no configuration, and is exactly the number an operator
 * would compare by hand.
 */
export async function bindMachineToOrigin(input: {
  originRoot: string;
  publicKeyPath: string;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  targetRoot?: string;
  now?: Date;
  /** The version being installed, when the caller knows it. */
  installedVersion?: string;
  /** Bind anyway, for an operator who means it. */
  allowBehind?: boolean;
}): Promise<OriginBinding> {
  const {
    originRoot: _originRoot,
    publicKeyPath: _publicKeyPath,
    installedVersion,
    allowBehind,
    ...where
  } = input;
  if (installedVersion !== undefined && allowBehind !== true) {
    const offered = await readOriginFreshness({
      originRoot: input.originRoot,
      publicKeyPem: await Bun.file(input.publicKeyPath).text(),
      ...(input.now ? { now: input.now } : {}),
    });
    if (
      offered.status === 'readable' &&
      compareSemanticVersions(offered.version, installedVersion) < 0
    ) {
      throw new Error(
        `Refusing to bind: ${describeOriginFreshness(offered)}, which is behind the ${installedVersion} being installed. Pass --allow-behind-origin to bind anyway.`,
      );
    }
  }
  await writeConsumerOriginProfile(input);
  return describeOriginBinding(where);
}

/** What an operator is told about where this machine's updates will come from. */
/**
 * Whether this machine now runs a version its bound origin does not know.
 *
 * The comparison existed and worked, but only at the moment of BINDING: binding
 * refuses a store offering less than the version being installed, which once saved
 * a node from resolving a release twenty-eight minors old as its authority. With a
 * binding already in place an ordinary install compared nothing, so a machine could
 * walk seven releases past its own signed copy while every receipt said `bound` at
 * the old channel version — measured on a live node running 0.125.0 whose replica's
 * channel head said 0.118.0 and whose release directory held nothing from the last
 * seven waves.
 *
 * Reported rather than refused: installing from a clone at a tag is a legitimate
 * path, and the machine in question had no delivery to it at all, so a refusal
 * would have stopped work that was correct. `null` when there is nothing to compare
 * — unbound, unreadable, or a channel head this store cannot answer for.
 */
export function originBehindInstalledVersion(
  binding: OriginBinding,
  installedVersion: string,
): { origin: string; installed: string } | null {
  if (binding.status !== 'bound' || binding.channelVersion === null) return null;
  if (compareSemanticVersions(binding.channelVersion, installedVersion) >= 0) return null;
  return { origin: binding.channelVersion, installed: installedVersion };
}

/** The sentence an operator reads when the origin is behind what was installed. */
export function describeOriginBehindInstalled(lag: {
  origin: string;
  installed: string;
}): string {
  return (
    `! this machine now runs ${lag.installed} and its bound origin knows ${lag.origin}: ` +
    'the signed copy is behind what is installed, so nothing here resolves the installed ' +
    'release from it. Configure signed GitHub Releases with `devkit source --github-releases` or run `devkit update`.'
  );
}

export function describeOriginBindingLine(binding: OriginBinding): string {
  if (binding.status === 'bound') {
    return `✓ bound to the signed origin ${binding.originRoot}${
      binding.channelVersion === null
        ? ' (channel head unreadable)'
        : ` (channel at ${binding.channelVersion})`
    }${describeBindingFreshness(binding.freshness)}`;
  }
  if (binding.status === 'unreadable') {
    return `! origin profile is unusable, so nothing answers: ${binding.detail}`;
  }
  return `! not bound to a signed origin, so the public mirror answers — ${binding.profilePath} is absent`;
}
