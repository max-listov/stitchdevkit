import path from 'node:path';
import { z } from 'zod';
import { readConsumerReceiptFile } from '../accountability/receipt-read.ts';
import { compareSemanticVersions } from '../semantic-version.ts';
import {
  type ConsumerOriginProfileOutcome,
  readConsumerOriginProfile,
} from './origin-profile.ts';
import { consumerReleaseTooOld } from './receipt-layout.ts';

/** Where the proposed suite came from. Never inferred, always carried. */
export type UpdateTargetProvenance = 'explicit-tag' | 'signed-origin';

/** Whose binding names the signed origin: the machine's profile, or the command's arguments. */
type DefaultOriginState = 'installed' | 'explicit';

export interface UpdateTargetResolution {
  tag: string;
  version: string;
  provenance: UpdateTargetProvenance;
  defaultOrigin: DefaultOriginState;
  originRoot: string;
  publicKeyPem: string;
}

type DowngradeVerdict =
  | { status: 'allowed' }
  | {
      status: 'downgrade-refused';
      installedVersion: string;
      targetVersion: string;
      provenance: UpdateTargetProvenance;
      defaultOrigin: DefaultOriginState;
    };

/* Schema 6 names the release itself; the version is in the signed record. */
const ReleaseReceiptSchema = z
  .object({
    schemaVersion: z.literal(6),
    release: z.object({ version: z.string().min(1) }).loose(),
  })
  .loose();

/**
 * The suite this consumer is running, read from its own receipt.
 *
 * A consumer that has never adopted a suite has no installed version, and that
 * is not an error: the first adoption cannot be a downgrade.
 */
/**
 * Four answers, because they mean four different things.
 *
 * `absent` is a consumer that has never adopted a suite, and its first adoption
 * cannot be a downgrade. `corrupt` is a receipt or manifest that was read and is
 * not what it must be. `unavailable` is a receipt or manifest that could not be
 * read at all (permissions, I/O): the installed version is unknown, not absent.
 * Folding either of the last two into `absent` switches the downgrade protection
 * *off* for exactly the machine an accidental downgrade hurts most, so both
 * refuse the update.
 */
type InstalledSuiteOutcome =
  | { status: 'installed'; version: string }
  | { status: 'absent' }
  /** A consumer older than the updater reads: a receipt in an earlier layout, or a release before the minimum. */
  | { status: 'too-old'; version: string | null }
  | { status: 'corrupt'; detail: string }
  | { status: 'unavailable'; detail: string; cause: unknown };

export async function readInstalledSuite(
  consumerRoot: string,
): Promise<InstalledSuiteOutcome> {
  const identity = await readConsumerSuiteIdentity(consumerRoot);
  return identity.status === 'installed' && consumerReleaseTooOld(identity.version)
    ? { status: 'too-old', version: identity.version }
    : identity;
}

/**
 * The controller needs the signed receipt's version to prevent downgrades. Whether that
 * installation can be migrated belongs to the verified target updater, whose reader can
 * differ from the controller's. This reader never grants authority to apply a receipt.
 */
export async function readConsumerSuiteIdentity(
  consumerRoot: string,
): Promise<InstalledSuiteOutcome> {
  const receiptRead = await readConsumerReceiptFile(path.resolve(consumerRoot));
  if (receiptRead.status === 'absent') return { status: 'absent' };
  if (receiptRead.status === 'unreadable')
    return {
      status: 'unavailable',
      detail: '.devkit/dependencies.json cannot be read',
      cause: receiptRead.cause,
    };
  const parsedReceipt = receiptRead.value;
  const released = ReleaseReceiptSchema.safeParse(parsedReceipt);
  if (released.success)
    return { status: 'installed', version: released.data.release.version };
  const declared =
    typeof parsedReceipt === 'object' && parsedReceipt !== null
      ? Reflect.get(parsedReceipt, 'schemaVersion')
      : undefined;
  if (typeof declared === 'number' && Number.isInteger(declared) && declared < 6)
    return { status: 'too-old', version: null };
  return {
    status: 'corrupt',
    detail: '.devkit/dependencies.json is not a valid receipt',
  };
}

/**
 * The sentence for a machine with no usable signed origin.
 *
 * A suite comes only from a signed origin: the public GitHub Release holds the
 * npm archive, not a suite, so there is nowhere else to read one from.
 */
function noOriginRefusal(
  outcome: Exclude<ConsumerOriginProfileOutcome, { status: 'installed' }>,
): Error {
  const why =
    outcome.status === 'corrupt'
      ? `the signed origin profile cannot be used: ${outcome.detail} (${outcome.profilePath})`
      : `this machine has no signed origin profile at ${outcome.profilePath}`;
  return new Error(
    `origin-unavailable: ${why}. Install one, or pass --origin with --trust-key; a project that installs DevKit from npm updates it with its package manager.`,
  );
}

/**
 * Choose where the update reads from, and say so out loud.
 *
 * The order is fixed: an exact tag wins, then an explicitly passed origin, then
 * the machine's own origin profile. Every branch reports which one answered,
 * because the failure this exists to prevent looked exactly like success.
 */
export async function resolveUpdateTarget(input: {
  explicitTag?: string | undefined;
  explicitOriginRoot?: string | undefined;
  explicitPublicKeyPem?: string | undefined;
  resolveSignedOrigin: (binding: {
    originRoot: string;
    publicKeyPem: string;
  }) => Promise<string>;
  profile?: () => Promise<ConsumerOriginProfileOutcome>;
}): Promise<UpdateTargetResolution> {
  const tagVersion = (tag: string): string => (tag.startsWith('v') ? tag.slice(1) : tag);
  const explicit =
    input.explicitOriginRoot && input.explicitPublicKeyPem
      ? { originRoot: input.explicitOriginRoot, publicKeyPem: input.explicitPublicKeyPem }
      : null;
  /*
   * A tag names the version, not where to fetch it: the delegating updater passes
   * the tag its own resolution found in the profile, and no origin, so the
   * machine's binding is where it is read from.
   */
  const bound = async (): Promise<{
    binding: { originRoot: string; publicKeyPem: string };
    defaultOrigin: DefaultOriginState;
  }> => {
    if (explicit) return { binding: explicit, defaultOrigin: 'explicit' };
    const outcome = await (input.profile ?? readConsumerOriginProfile)();
    if (outcome.status !== 'installed') throw noOriginRefusal(outcome);
    return {
      binding: {
        originRoot: outcome.profile.originRoot,
        publicKeyPem: outcome.publicKeyPem,
      },
      defaultOrigin: 'installed',
    };
  };
  const { binding, defaultOrigin } = await bound();
  if (input.explicitTag) {
    return {
      tag: input.explicitTag,
      version: tagVersion(input.explicitTag),
      provenance: 'explicit-tag',
      defaultOrigin,
      ...binding,
    };
  }
  /*
   * The operator said where releases come from; an unavailable origin is a
   * failure to report, not a reason to read somewhere else.
   */
  const tag = await input.resolveSignedOrigin(binding);
  return {
    tag,
    version: tagVersion(tag),
    provenance: 'signed-origin',
    defaultOrigin,
    ...binding,
  };
}

/**
 * Refuse a resolved target older than what is installed.
 *
 * The comparison is semantic, not lexical, and it runs before staging: by the
 * time bytes are on disk the transaction already looks ordinary. An explicit
 * intent is the only way past, and it must name the exact version — a stale
 * marker is never allowed to deployment in for a decision.
 */
export function classifyUpdateTarget(input: {
  installedVersion: string | null;
  resolution: UpdateTargetResolution;
  downgradeIntent?: boolean;
}): DowngradeVerdict {
  if (input.installedVersion === null) return { status: 'allowed' };
  if (input.downgradeIntent && input.resolution.provenance === 'explicit-tag') {
    return { status: 'allowed' };
  }
  if (compareSemanticVersions(input.resolution.version, input.installedVersion) >= 0) {
    return { status: 'allowed' };
  }
  return {
    status: 'downgrade-refused',
    installedVersion: input.installedVersion,
    targetVersion: input.resolution.version,
    provenance: input.resolution.provenance,
    defaultOrigin: input.resolution.defaultOrigin,
  };
}

/** What an operator has to read to know what to do next. */
export function describeDowngradeRefusal(verdict: {
  installedVersion: string;
  targetVersion: string;
  provenance: UpdateTargetProvenance;
  defaultOrigin: DefaultOriginState;
  /** The operator named the version (`--version`), rather than taking what the channel offers. */
  requested?: boolean;
  /** What the signed stable channel offers now, when it was read. */
  channelVersion?: string | null;
}): string {
  if (verdict.requested && verdict.provenance === 'signed-origin')
    return `downgrade-refused: installed ${verdict.installedVersion}, you asked for ${verdict.targetVersion}, which is older. The signed stable channel offers ${verdict.channelVersion ?? 'a version that could not be read'}.\n  ${
      verdict.channelVersion &&
      compareSemanticVersions(verdict.channelVersion, verdict.installedVersion) < 0
        ? 'The channel is behind this consumer as well: publish the newer suite, or state an explicit downgrade intent.'
        : `Ask for a version not older than ${verdict.installedVersion}, or run without --version to take what the channel offers.`
    }`;
  const source =
    verdict.provenance === 'signed-origin'
      ? 'the signed stable channel'
      : 'the exact tag you passed';
  const remediation =
    verdict.provenance === 'explicit-tag'
      ? '\n  Pass --allow-downgrade together with the exact tag to state the intent.'
      : `\n  ${source} is behind this consumer. Publish the newer suite, or state an explicit downgrade intent.`;
  return `downgrade-refused: installed ${verdict.installedVersion}, ${source} resolved ${verdict.targetVersion}${verdict.channelVersion && verdict.channelVersion !== verdict.targetVersion ? ` (it offers ${verdict.channelVersion})` : ''}.${remediation}`;
}
