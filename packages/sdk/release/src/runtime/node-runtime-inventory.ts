import { randomUUID } from 'node:crypto';
import { readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { ignoreMissing, lstatOrNull, presenceOf } from '../../../src/fs-presence.ts';
import { syncDirectory } from '../../../src/sync-directory.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  BoundedStatFingerprintCache,
  regularFileFingerprint,
} from '../host-apps/stat-fingerprint-cache.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import {
  finalizeNodeRuntimeHolders,
  type NodeRuntimeHolderBucket,
  NodeRuntimeHolderSchema,
  scanNodeRuntimeHolders,
} from './node-runtime-holders.ts';
import {
  nodeRuntimeExecutablePath,
  nodeRuntimesDirectory,
  parseNodeRuntimeId,
} from './node-runtime-store.ts';

const InstalledNodeRuntimeSchema = z.strictObject({
  id: z.string().min(1),
  version: z.string().min(1),
  sha12: z.string().regex(/^[0-9a-f]{12}$/),
  executable: AbsolutePathSchema,
  sha256: Sha256HexSchema.nullable(),
  integrity: z.enum(['verified', 'missing', 'digest-mismatch', 'not-regular-file']),
  heldBy: z.array(NodeRuntimeHolderSchema),
});
type InstalledNodeRuntime = z.infer<typeof InstalledNodeRuntimeSchema>;

const MissingNodeRuntimeSchema = z.strictObject({
  id: z.string().min(1),
  executable: AbsolutePathSchema,
  heldBy: z.array(NodeRuntimeHolderSchema),
});

const UnreadableNodeRuntimeHolderSchema = z.strictObject({
  path: AbsolutePathSchema,
  reason: z.string().min(1),
});

export const NodeRuntimesReportSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('unreadable'),
    storeDirectory: AbsolutePathSchema,
    reason: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal('ok'),
    storeDirectory: AbsolutePathSchema,
    runtimes: z.array(InstalledNodeRuntimeSchema),
    missingRuntimes: z.array(MissingNodeRuntimeSchema),
    unreadableHolders: z.array(UnreadableNodeRuntimeHolderSchema),
  }),
]);
export type NodeRuntimesReport = z.infer<typeof NodeRuntimesReportSchema>;

interface NodeRuntimeGcResult {
  removed: string[];
  retained: string[];
  skippedReason: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function resolveRuntimesDirectories(
  stateRoot: string,
): Promise<{ storeDirectory: string; aliases: string[] }> {
  const declared = nodeRuntimesDirectory(stateRoot);
  const resolved = await presenceOf(() => realpath(declared));
  if (resolved.status === 'ok' && resolved.value !== declared) {
    return { storeDirectory: resolved.value, aliases: [resolved.value, declared] };
  }
  return { storeDirectory: declared, aliases: [declared] };
}

const runtimeDigests = new BoundedStatFingerprintCache<string>(64);

/**
 * The digest of a runtime executable, read again only when its `dev:ino:mtime:ctime:size` moves:
 * a node snapshot read every few seconds hashed the 100 MB executable each time, a tenth of a
 * second of a core per read. Bytes cannot change in place without moving `ctime`, and a digest is
 * kept only when the file read is the one stated before and after the read.
 */
async function runtimeExecutableDigest(executable: string): Promise<string> {
  const before = await regularFileFingerprint(executable);
  const cached = runtimeDigests.get(executable, before);
  if (cached.hit) return cached.value;
  const digest = await fileSha256(executable);
  const after = await regularFileFingerprint(executable);
  runtimeDigests.set(
    executable,
    before !== null && before === after ? before : null,
    digest,
  );
  return digest;
}

async function inspectRuntimeEntry(input: {
  storeDirectory: string;
  id: string;
  version: string;
  sha12: string;
  bucket: NodeRuntimeHolderBucket | undefined;
}): Promise<InstalledNodeRuntime> {
  const executable = nodeRuntimeExecutablePath(input.storeDirectory, input.id);
  const heldBy = finalizeNodeRuntimeHolders(input.bucket);
  const statResult = await presenceOf(() => lstatOrNull(executable));
  if (statResult.status === 'unavailable') {
    return {
      id: input.id,
      version: input.version,
      sha12: input.sha12,
      executable,
      sha256: null,
      integrity: 'not-regular-file',
      heldBy,
    };
  }
  if (statResult.status === 'absent' || statResult.value === null) {
    return {
      id: input.id,
      version: input.version,
      sha12: input.sha12,
      executable,
      sha256: null,
      integrity: 'missing',
      heldBy,
    };
  }
  if (!statResult.value.isFile()) {
    return {
      id: input.id,
      version: input.version,
      sha12: input.sha12,
      executable,
      sha256: null,
      integrity: 'not-regular-file',
      heldBy,
    };
  }
  const digest = await presenceOf(() => runtimeExecutableDigest(executable));
  if (digest.status !== 'ok') {
    return {
      id: input.id,
      version: input.version,
      sha12: input.sha12,
      executable,
      sha256: null,
      integrity: digest.status === 'absent' ? 'missing' : 'not-regular-file',
      heldBy,
    };
  }
  const expectedDigests = input.bucket?.expectedDigests ?? new Set<string>();
  const matchesSlot = digest.value.startsWith(input.sha12);
  const matchesHolders = [...expectedDigests].every(
    (expected) => expected === digest.value,
  );
  return {
    id: input.id,
    version: input.version,
    sha12: input.sha12,
    executable,
    sha256: digest.value,
    integrity: matchesSlot && matchesHolders ? 'verified' : 'digest-mismatch',
    heldBy,
  };
}

async function inspectNodeRuntimesInternal(
  nodeStateRoot: string,
  extraRuntimeRoots: readonly string[],
): Promise<{ report: NodeRuntimesReport; unsettledCandidates: string[] }> {
  const stateRoot = path.resolve(nodeStateRoot);
  const { storeDirectory, aliases } = await resolveRuntimesDirectories(stateRoot);
  const listing = await presenceOf(() =>
    readdir(storeDirectory, { withFileTypes: true }),
  );
  if (listing.status === 'unavailable') {
    return {
      report: NodeRuntimesReportSchema.parse({
        status: 'unreadable',
        storeDirectory,
        reason: errorMessage(listing.cause),
      }),
      unsettledCandidates: [],
    };
  }
  const scan = await scanNodeRuntimeHolders(stateRoot, aliases, extraRuntimeRoots);
  const installedIds = new Set<string>();
  const runtimes: InstalledNodeRuntime[] = [];
  if (listing.status === 'ok') {
    const entries = [...listing.value].sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const parsed = parseNodeRuntimeId(entry.name);
      if (!parsed) continue;
      installedIds.add(parsed.id);
      runtimes.push(
        await inspectRuntimeEntry({
          storeDirectory,
          ...parsed,
          bucket: scan.byRuntimeId.get(parsed.id),
        }),
      );
    }
  }
  const missingRuntimes = [...scan.byRuntimeId.entries()]
    .filter(([id]) => !installedIds.has(id))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, bucket]) => ({
      id,
      executable: nodeRuntimeExecutablePath(storeDirectory, id),
      heldBy: finalizeNodeRuntimeHolders(bucket),
    }));
  const unreadableHolders = [...scan.unreadableHolders].sort(
    (left, right) =>
      left.path.localeCompare(right.path) || left.reason.localeCompare(right.reason),
  );
  return {
    report: NodeRuntimesReportSchema.parse({
      status: 'ok',
      storeDirectory,
      runtimes,
      missingRuntimes,
      unreadableHolders,
    }),
    unsettledCandidates: scan.unsettledCandidates,
  };
}

export async function inspectNodeRuntimes(
  nodeStateRoot: string,
  options: { extraRuntimeRoots?: readonly string[] } = {},
): Promise<NodeRuntimesReport> {
  const { report } = await inspectNodeRuntimesInternal(
    nodeStateRoot,
    options.extraRuntimeRoots ?? [],
  );
  return report;
}

export function nodeRuntimesHealthy(report: NodeRuntimesReport): boolean {
  return (
    report.status === 'ok' &&
    report.missingRuntimes.length === 0 &&
    report.unreadableHolders.length === 0 &&
    report.runtimes.every((runtime) => runtime.integrity === 'verified')
  );
}

/**
 * Removes runtime directories under `<nodeStateRoot>/runtimes/` referenced by no retained
 * release across the entire node. Fails closed (removes nothing) when any node registry,
 * release metadata, manifest, or in-flight candidate directory cannot be proven safe.
 */
export async function collectUnusedNodeRuntimes(input: {
  nodeStateRoot: string;
  extraRuntimeRoots?: readonly string[];
}): Promise<NodeRuntimeGcResult> {
  const stateRoot = path.resolve(input.nodeStateRoot);
  const storeExists = await lstatOrNull(nodeRuntimesDirectory(stateRoot));
  if (storeExists === null) {
    return { removed: [], retained: [], skippedReason: null };
  }
  return withNodeStateLock({ stateRoot, name: 'runtimes' }, async () => {
    const { report, unsettledCandidates } = await inspectNodeRuntimesInternal(
      stateRoot,
      input.extraRuntimeRoots ?? [],
    );
    if (report.status !== 'ok') {
      return {
        removed: [],
        retained: [],
        skippedReason: `runtime store unreadable: ${report.reason}`,
      };
    }
    const allIds = report.runtimes.map((runtime) => runtime.id);
    if (report.unreadableHolders.length > 0) {
      return {
        removed: [],
        retained: allIds,
        skippedReason: `unreadable release holder (${report.unreadableHolders[0]?.path})`,
      };
    }
    if (unsettledCandidates.length > 0) {
      return {
        removed: [],
        retained: allIds,
        skippedReason: `unsettled release candidate (${unsettledCandidates[0]})`,
      };
    }
    const removed: string[] = [];
    const retained: string[] = [];
    for (const runtime of report.runtimes) {
      if (runtime.heldBy.length > 0) {
        retained.push(runtime.id);
        continue;
      }
      const sourceDir = path.join(report.storeDirectory, runtime.id);
      const trashDir = path.join(
        report.storeDirectory,
        `.removing-${runtime.id}-${process.pid}-${randomUUID()}`,
      );
      await rename(sourceDir, trashDir);
      await syncDirectory(report.storeDirectory);
      await rm(trashDir, { recursive: true, force: true }).catch(
        ignoreMissing(`removed node runtime ${runtime.id}`),
      );
      removed.push(runtime.id);
    }
    return { removed, retained, skippedReason: null };
  });
}
