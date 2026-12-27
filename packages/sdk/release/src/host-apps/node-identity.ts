import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { ReleaseVersionSchema } from '../../../src/release-version.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseNodeIdSchema } from '../node/identity.ts';
import { withNodeStateLock } from '../node/state-lock.ts';

/**
 * Who this machine is.
 *
 * `ReleaseNodeId` existed as a contract, was exported, and was never written to
 * disk: it arrived as an argument, and the installer filled it in from the
 * hostname when nobody passed one. That is not an identity — it is a guess that
 * changes when someone renames the host, and it was stored in the host profile,
 * which every install overwrites.
 *
 * Every resource this node is about to own — a port reservation, an nginx
 * fragment, a deployment, an inbound channel — has to be able to name its owner.
 * So the identity lives in its own file, is assigned exactly once, and is read
 * before it is written.
 */
export const NodeIdentitySchema = z.strictObject({
  schema: z.literal('node-identity/v1'),
  nodeId: ReleaseNodeIdSchema,
  assignedAt: UtcInstantSchema,
  assignedByVersion: ReleaseVersionSchema,
  /**
   * A fingerprint of the machine this identity was assigned on.
   *
   * A copied disk image copies the identity with it, and two nodes answering
   * to one key is not file corruption — it is two owners of every resource
   * filed under that key, and neither of them finds out. `null` means the
   * machine offered nothing to fingerprint, which is recorded as ignorance
   * rather than guessed at, and identities written before this field existed
   * read as exactly that.
   */
  origin: Sha256HexSchema.nullable().default(null),
  /**
   * The names this node answered to before, oldest first.
   *
   * A rename is not an edit of the current name: every resource filed under the
   * old one — a port reservation, an nginx fragment, a catalog row — was filed
   * by a machine that no longer calls itself that, and whoever reads those
   * records later needs the trail. Identities written before this field existed
   * read as never renamed, which is what they are.
   */
  previousNodeIds: z.array(ReleaseNodeIdSchema).max(16).default([]),
});
export type NodeIdentity = z.infer<typeof NodeIdentitySchema>;

/**
 * What this machine can host. Unlike the identity it is recomputed on every
 * install: it describes what the node is able to do now, not what it was.
 */
const NodeCapabilityRecordSchema = z
  .strictObject({
    schema: z.literal('release-node-capabilities/v1'),
    nodeId: ReleaseNodeIdSchema,
    revision: z.number().int().nonnegative(),
    capabilities: z.array(z.string().regex(/^[a-z0-9-]+$/)),
  })
  .superRefine((value, context) => {
    const canonical = [...new Set(value.capabilities)].sort();
    if (
      canonical.length !== value.capabilities.length ||
      canonical.some((entry, index) => entry !== value.capabilities[index])
    ) {
      context.addIssue({
        code: 'custom',
        path: ['capabilities'],
        message: 'node capabilities must be unique and canonically sorted',
      });
    }
  });
export type NodeCapabilityRecord = z.infer<typeof NodeCapabilityRecordSchema>;

export type NodeIdentityOutcome =
  | { status: 'installed'; identity: NodeIdentity }
  | { status: 'not-installed'; identityFile: string }
  | { status: 'corrupt'; identityFile: string; detail: string };

export function nodeIdentityFile(stateRoot: string): string {
  return path.join(stateRoot, 'node-identity.json');
}

export function nodeCapabilityFile(stateRoot: string): string {
  return path.join(stateRoot, 'node-capabilities.json');
}

async function publishAtomically(target: string, content: string): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  await writeFileAtomic(target, content, { mode: 0o644, durability: 'directory' });
}

export async function readNodeIdentity(stateRoot: string): Promise<NodeIdentityOutcome> {
  const identityFile = nodeIdentityFile(stateRoot);
  const raw = await readFile(identityFile, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (raw === null) return { status: 'not-installed', identityFile };
  const parsed = NodeIdentitySchema.safeParse(parseJsonOrNull(raw));
  return parsed.success
    ? { status: 'installed', identity: parsed.data }
    : { status: 'corrupt', identityFile, detail: 'node identity content is not valid' };
}

/**
 * What this machine can prove about itself, or nothing.
 *
 * Hashed rather than stored: the identity file is read by things that have no
 * business learning the host's machine id, and a fingerprint answers the only
 * question asked of it — is this the same machine — without carrying the value.
 */
async function machineOriginFingerprint(input?: {
  read?: () => Promise<string | null>;
}): Promise<string | null> {
  const raw = input?.read
    ? await input.read()
    : await readFile('/etc/machine-id', 'utf8').catch(
        async () => await readTextOrNull('/var/lib/dbus/machine-id'),
      );
  const value = raw?.trim();
  return value ? sha256Hex(value) : null;
}

export async function assertNodeIdentityOrigin(
  identity: NodeIdentity,
  readMachineId?: () => Promise<string | null>,
): Promise<void> {
  const here = await machineOriginFingerprint(
    readMachineId ? { read: readMachineId } : {},
  );
  if (identity.origin !== null && here !== null && here !== identity.origin)
    throw new Error(
      `host-apps-node-identity-foreign-origin: ${identity.nodeId} was assigned on another machine. Two nodes answering to one id own the same resources without either finding out; adopt it deliberately or assign this machine its own.`,
    );
}

/**
 * Assign once, then never again.
 *
 * A corrupt file is refused rather than repaired: reassigning would make this
 * machine a different node while every resource it already owns still names the
 * old one. A caller asking for an id that disagrees with the installed one is
 * refused for the same reason — renaming a node is not an install-time side
 * effect.
 */
type NodeIdentityRenameOutcome =
  | { status: 'renamed'; identity: NodeIdentity; from: string }
  | { status: 'already'; identity: NodeIdentity }
  | { status: 'not-installed'; identityFile: string }
  | { status: 'unexpected-name'; identity: NodeIdentity; expected: string };

/**
 * Move this node's identity to a new name, keeping the old one as history.
 *
 * Renaming was refused outright, which was right while there was nothing to do
 * it properly: the identity is assigned once because port reservations, nginx
 * fragments, catalog rows and inbound channels are all filed under it, and a name
 * that follows the machine's hostname is a guess rather than an identity. What
 * was missing is the deliberate operation, and its absence had a cost: an
 * operator renamed a machine, edited the node profile to match, and the node
 * stopped being able to install anything at all — every surface update refused
 * with `host-apps-node-identity-already-assigned`, so a production node could not
 * receive a release.
 *
 * The caller states the name it believes this node currently has. A node that
 * already answers to the new name is `already`, which makes a repeat harmless; a
 * node whose current name is something else is `unexpected-name` rather than
 * renamed under an assumption. What this does not do is move the records filed
 * under the old name — it reports them, and the next ordinary install republishes
 * the node's own documents.
 */
export async function renameNodeIdentity(input: {
  stateRoot: string;
  to: string;
  from?: string | undefined;
  version: string;
  now?: () => Date;
}): Promise<NodeIdentityRenameOutcome> {
  const to = ReleaseNodeIdSchema.parse(input.to);
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'node-identity',
    },
    async () => {
      const outcome = await readNodeIdentity(input.stateRoot);
      if (outcome.status === 'corrupt') {
        throw new Error(`host-apps-node-identity-corrupt: ${outcome.identityFile}`);
      }
      if (outcome.status === 'not-installed') {
        return { status: 'not-installed', identityFile: outcome.identityFile };
      }
      const current = outcome.identity;
      if (current.nodeId === to) return { status: 'already', identity: current };
      if (input.from !== undefined && input.from !== current.nodeId) {
        return { status: 'unexpected-name', identity: current, expected: input.from };
      }
      const identity = NodeIdentitySchema.parse({
        ...current,
        nodeId: to,
        assignedAt: (input.now ?? (() => new Date()))().toISOString(),
        assignedByVersion: input.version,
        previousNodeIds: [...current.previousNodeIds, current.nodeId].slice(-16),
      });
      await publishAtomically(
        nodeIdentityFile(input.stateRoot),
        `${JSON.stringify(identity, null, 2)}\n`,
      );
      return { status: 'renamed', identity, from: current.nodeId };
    },
  );
}

export async function assignNodeIdentity(input: {
  stateRoot: string;
  requestedNodeId?: string | undefined;
  version: string;
  now?: () => Date;
  readMachineId?: () => Promise<string | null>;
  /** Taking over an identity that arrived with a disk image is a decision. */
  adoptForeignOrigin?: boolean;
}): Promise<NodeIdentity> {
  /*
   * Read, decide and write as one step. Two installers used to both read "no
   * identity yet", both decide on their own id, and the later rename won — a
   * lost update that looked like success on both sides.
   */
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'node-identity',
    },
    async () => await assignNodeIdentityUnderLock(input),
  );
}

async function assignNodeIdentityUnderLock(input: {
  stateRoot: string;
  requestedNodeId?: string | undefined;
  version: string;
  now?: () => Date;
  readMachineId?: () => Promise<string | null>;
  adoptForeignOrigin?: boolean;
}): Promise<NodeIdentity> {
  const outcome = await readNodeIdentity(input.stateRoot);
  if (outcome.status === 'corrupt') {
    throw new Error(`host-apps-node-identity-corrupt: ${outcome.identityFile}`);
  }
  if (outcome.status === 'installed') {
    if (input.requestedNodeId && input.requestedNodeId !== outcome.identity.nodeId) {
      throw new Error(
        `host-apps-node-identity-already-assigned: ${outcome.identity.nodeId}`,
      );
    }
    /*
     * Both sides have to be knowable before disagreement means anything. An
     * identity written before this field existed, or a machine that offers
     * nothing to fingerprint, is not evidence of a clone.
     */
    if (!input.adoptForeignOrigin)
      await assertNodeIdentityOrigin(outcome.identity, input.readMachineId);
    return outcome.identity;
  }
  if (!input.requestedNodeId) {
    throw new Error('host-apps-node-identity-requires-explicit-node-id');
  }
  /*
   * The canonical node id is narrower than the host profile ever was, because
   * it becomes the key of everything this node owns. An id that does not fit is
   * refused by name rather than normalized: silently rewriting it would rename
   * the machine, which is the one thing assignment must never do.
   */
  if (!ReleaseNodeIdSchema.safeParse(input.requestedNodeId).success) {
    throw new Error(
      `host-apps-node-identity-not-canonical: ${input.requestedNodeId} (expected lowercase letters, digits and hyphens)`,
    );
  }
  const identity = NodeIdentitySchema.parse({
    schema: 'node-identity/v1',
    nodeId: input.requestedNodeId,
    assignedAt: (input.now ?? (() => new Date()))().toISOString(),
    assignedByVersion: input.version,
    origin: await machineOriginFingerprint(
      input.readMachineId ? { read: input.readMachineId } : {},
    ),
  });
  await publishAtomically(
    nodeIdentityFile(input.stateRoot),
    `${JSON.stringify(identity, null, 2)}\n`,
  );
  return identity;
}

type NodeCapabilityOutcome =
  | { status: 'installed'; record: NodeCapabilityRecord }
  | { status: 'not-installed' }
  | { status: 'corrupt' };

/**
 * Corruption is not absence.
 *
 * They used to collapse into the same `null`, and the publisher read `null` as
 * "there were no records", so a damaged file restarted the revision at zero —
 * breaking the monotonicity that is the only reason the field exists.
 */
export async function readNodeCapabilityOutcome(
  stateRoot: string,
): Promise<NodeCapabilityOutcome> {
  const raw = await readTextOrNull(nodeCapabilityFile(stateRoot));
  if (raw === null) return { status: 'not-installed' };
  const parsed = NodeCapabilityRecordSchema.safeParse(parseJsonOrNull(raw));
  return parsed.success
    ? { status: 'installed', record: parsed.data }
    : { status: 'corrupt' };
}

/** Recomputed on every install; the revision only ever moves forward. */
export async function publishNodeCapabilities(input: {
  stateRoot: string;
  nodeId: string;
  capabilities: readonly string[];
}): Promise<NodeCapabilityRecord> {
  return await withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'node-capabilities' },
    async () => await publishNodeCapabilitiesUnderLock(input),
  );
}

async function publishNodeCapabilitiesUnderLock(input: {
  stateRoot: string;
  nodeId: string;
  capabilities: readonly string[];
}): Promise<NodeCapabilityRecord> {
  const outcome = await readNodeCapabilityOutcome(input.stateRoot);
  if (outcome.status === 'corrupt') {
    throw new Error(
      `host-apps-node-capabilities-corrupt: ${nodeCapabilityFile(input.stateRoot)} — a damaged record cannot be read as "there were none"`,
    );
  }
  const previous = outcome.status === 'installed' ? outcome.record : null;
  const record = NodeCapabilityRecordSchema.parse({
    schema: 'release-node-capabilities/v1',
    nodeId: input.nodeId,
    revision: (previous?.revision ?? -1) + 1,
    capabilities: [...new Set(input.capabilities)].sort(),
  });
  await publishAtomically(
    nodeCapabilityFile(input.stateRoot),
    `${JSON.stringify(record, null, 2)}\n`,
  );
  return record;
}
