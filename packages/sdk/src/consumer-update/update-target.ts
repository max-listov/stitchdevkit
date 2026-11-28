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
export type UpdateTargetProvenance = 'explicit-tag' | 'signed-origin' | 'mirror';

/** Why the machine is or is not bound to a signed origin. */
type DefaultOriginState = 'installed' | 'explicit' | 'missing' | 'corrupt';

export interface UpdateTargetResolution {
  tag: string;
  version: string;
  provenance: UpdateTargetProvenance;
  defaultOrigin: DefaultOriginState;
  originRoot: string | null;
  publicKeyPem: string | null;
  /** Present when the machine is bound but the binding could not be honoured. */
  detail: string | null;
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
 * Choose where the default update reads from, and say so out loud.
 *
 * The order is fixed: an exact tag wins, then an explicitly passed origin, then
 * the machine's own origin profile, then the mirror. Every branch reports which
 * one answered, because the failure this exists to prevent looked exactly like
 * success.
 */
export async function resolveUpdateTarget(input: {
  explicitTag?: string | undefined;
  explicitOriginRoot?: string | undefined;
  explicitPublicKeyPem?: string | undefined;
  resolveSignedOrigin: (binding: {
    originRoot: string;
    publicKeyPem: string;
  }) => Promise<string>;
  resolveMirror: () => Promise<string>;
  allowMirrorFallback?: boolean;
  profile?: () => Promise<ConsumerOriginProfileOutcome>;
}): Promise<UpdateTargetResolution> {
  const tagVersion = (tag: string): string => (tag.startsWith('v') ? tag.slice(1) : tag);
  if (input.explicitTag) {
    if (input.explicitOriginRoot) {
      return {
        tag: input.explicitTag,
        version: tagVersion(input.explicitTag),
        provenance: 'explicit-tag',
        defaultOrigin: 'explicit',
        originRoot: input.explicitOriginRoot,
        publicKeyPem: input.explicitPublicKeyPem ?? null,
        detail: null,
      };
    }
    /*
     * A tag names the version, not where to fetch it. Without an origin it came
     * from the public mirror even on a machine whose signed origin profile holds
     * that exact tag — and the delegating updater passes exactly that: the tag
     * its own resolution found in the profile, and no origin. So one command
     * resolved from the signed origin, fetched from the mirror, and recorded a
     * `github-release` receipt.
     */
    const outcome = await (input.profile ?? readConsumerOriginProfile)();
    return {
      tag: input.explicitTag,
      version: tagVersion(input.explicitTag),
      provenance: 'explicit-tag',
      defaultOrigin: outcome.status === 'installed' ? 'installed' : 'explicit',
      originRoot: outcome.status === 'installed' ? outcome.profile.originRoot : null,
      publicKeyPem: outcome.status === 'installed' ? outcome.publicKeyPem : null,
      detail: null,
    };
  }
  if (input.explicitOriginRoot && input.explicitPublicKeyPem) {
    const binding = {
      originRoot: input.explicitOriginRoot,
      publicKeyPem: input.explicitPublicKeyPem,
    };
    try {
      const tag = await input.resolveSignedOrigin(binding);
      return {
        tag,
        version: tagVersion(tag),
        provenance: 'signed-origin',
        defaultOrigin: 'explicit',
        originRoot: binding.originRoot,
        publicKeyPem: binding.publicKeyPem,
        detail: null,
      };
    } catch (error) {
      if (!input.allowMirrorFallback) throw error;
      const tag = await input.resolveMirror();
      return {
        tag,
        version: tagVersion(tag),
        provenance: 'mirror',
        defaultOrigin: 'explicit',
        originRoot: binding.originRoot,
        publicKeyPem: binding.publicKeyPem,
        detail: `signed origin unavailable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const outcome = await (input.profile ?? readConsumerOriginProfile)();
  if (outcome.status === 'installed') {
    const binding = {
      originRoot: outcome.profile.originRoot,
      publicKeyPem: outcome.publicKeyPem,
    };
    /*
     * A bound machine never falls through to the mirror on its own. The
     * operator said where releases come from; an unavailable origin is a
     * failure to report, not a reason to read somewhere else.
     */
    const tag = await input.resolveSignedOrigin(binding);
    return {
      tag,
      version: tagVersion(tag),
      provenance: 'signed-origin',
      defaultOrigin: 'installed',
      originRoot: binding.originRoot,
      publicKeyPem: binding.publicKeyPem,
      detail: null,
    };
  }
  const tag = await input.resolveMirror();
  return {
    tag,
    version: tagVersion(tag),
    provenance: 'mirror',
    defaultOrigin: outcome.status,
    originRoot: null,
    publicKeyPem: null,
    detail:
      outcome.status === 'corrupt'
        ? `${outcome.detail} (${outcome.profilePath})`
        : `no signed origin profile at ${outcome.profilePath}`,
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
      : verdict.provenance === 'mirror'
        ? 'the public mirror'
        : 'the exact tag you passed';
  const remediation =
    verdict.provenance === 'mirror' && verdict.defaultOrigin !== 'installed'
      ? `\n  No signed origin profile is installed on this machine, so ${source} answered. Install one, or pass --origin with --trust-key.`
      : verdict.provenance === 'explicit-tag'
        ? '\n  Pass --allow-downgrade together with the exact tag to state the intent.'
        : `\n  ${source} is behind this consumer. Publish the newer suite, or state an explicit downgrade intent.`;
  return `downgrade-refused: installed ${verdict.installedVersion}, ${source} resolved ${verdict.targetVersion}${verdict.channelVersion && verdict.channelVersion !== verdict.targetVersion ? ` (it offers ${verdict.channelVersion})` : ''}.${remediation}`;
}
