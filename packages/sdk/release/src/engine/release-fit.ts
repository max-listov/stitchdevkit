import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing, orNullWhenAbsent, readTextOrNull } from '../../../src/fs-presence.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { buildExecution } from '../build/build-resource-context.ts';
import { readBuildResourcePolicy } from '../build/build-resource-policy.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { measureReleaseCapacity } from '../release/capacity.ts';
import type { CapacityRetentionPolicy } from '../release/capacity-retention-contract.ts';
import { operatorLine } from './command-output.ts';
import {
  ensureRuntimeRoot,
  getActiveReleaseSha,
  pathExists,
  type ReleaseLayout,
} from './layout.ts';
import { describeReapedReservations } from './release-disk-registry.ts';
import { admitReleaseDisk } from './release-disk-reservation.ts';
import {
  ReleaseServingInventoryEvidenceSchema,
  releaseServingInventoryPath,
} from './release-inventory-evidence.ts';
import { measureReleaseTreeFootprint } from './release-tree-footprint.ts';

const DurableInventoryReceiptSchema = z.object({
  status: z.literal('verified'),
  sha: GitShaSchema,
  cleanup: z.object({
    releaseInventoryEvidence: z.array(
      z.object({
        artifactId: GitShaSchema,
        bytes: z.number().int().nonnegative(),
        digest: Sha256HexSchema.nullable(),
      }),
    ),
  }),
});
const ActiveReleaseIdentitySchema = z.object({
  sha: GitShaSchema,
});
const DurableGcIntentSchema = z.object({
  status: z.literal('completed'),
  finishedAt: UtcInstantSchema,
  report: z.object({
    releaseInventoryEvidence:
      DurableInventoryReceiptSchema.shape.cleanup.shape.releaseInventoryEvidence,
  }),
});

async function durableServingBytes(
  layout: ReleaseLayout,
  activeSha: string,
): Promise<{ bytes: number; digest: string | null } | null> {
  const activeRoot = path.join(layout.releasesRoot, activeSha);
  const [resolvedRoot, identityRaw] = await Promise.all([
    orNullWhenAbsent(() => realpath(activeRoot)),
    readTextOrNull(path.join(activeRoot, '.release.json')),
  ]);
  if (resolvedRoot !== path.resolve(activeRoot) || identityRaw === null) {
    throw new Error(
      `release-inventory-boundary-mismatch: active root ${activeSha} is absent, indirect or missing identity`,
    );
  }
  const identity = ActiveReleaseIdentitySchema.safeParse(JSON.parse(identityRaw));
  if (!identity.success || identity.data.sha !== activeSha) {
    throw new Error(
      `release-inventory-boundary-mismatch: active root ${activeSha} carries a different release identity`,
    );
  }
  /*
   * `layout` belongs to the candidate SHA.  Capacity admission asks about the
   * generation that is serving, so reading the candidate receipt here makes a
   * warm release look cold until that candidate has already finished.  Resolve
   * the receipt from the identity being proved instead.
   */
  const lifecycleReceiptPath = path.join(
    layout.runtimeRoot,
    'state/runtime/receipts',
    `${activeSha}.json`,
  );
  const raw = await readFile(lifecycleReceiptPath, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (raw !== null) {
    const receipt = DurableInventoryReceiptSchema.safeParse(JSON.parse(raw));
    if (receipt.success && receipt.data.sha === activeSha) {
      const inventory = receipt.data.cleanup.releaseInventoryEvidence.find(
        (entry) => entry.artifactId === activeSha,
      );
      if (inventory) return { bytes: inventory.bytes, digest: inventory.digest };
    }
  }
  const indexedRaw = await readFile(
    releaseServingInventoryPath(layout.runtimeRoot, activeSha),
    'utf8',
  ).catch((error: NodeJS.ErrnoException) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (indexedRaw !== null) {
    const indexed = ReleaseServingInventoryEvidenceSchema.safeParse(
      JSON.parse(indexedRaw),
    );
    if (indexed.success && indexed.data.artifactId === activeSha) {
      return {
        bytes: indexed.data.inventory.bytes,
        digest: indexed.data.inventory.digest,
      };
    }
  }
  /* A lifecycle receipt is not required for maintenance to have completed.
   * Never let an absent candidate or sha-named receipt suppress the active-SHA GC
   * evidence below. */
  /*
   * Completed maintenance is published into `receipts` before its mutable
   * intent can be compacted. Reading only the intent made durable evidence
   * disappear precisely after maintenance had finished: the lifecycle receipt
   * is intentionally sealed with a deferred cleanup report, while the stable
   * maintenance receipt held the exact inventory nobody consulted.
   *
   * Prefer the immutable receipt. The intent remains a compatibility fallback
   * for nodes where a completed pre-receipt engine left the report in place.
   */
  for (const root of [layout.gcReceiptsRoot, layout.gcIntentsRoot]) {
    const evidencePath = path.join(root, `${activeSha}.json`);
    const evidenceRaw = await readFile(evidencePath, 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (isMissing(error)) return null;
        throw error;
      },
    );
    if (evidenceRaw === null) continue;
    const evidence = DurableGcIntentSchema.safeParse(JSON.parse(evidenceRaw));
    if (!evidence.success) continue;
    const inventory = evidence.data.report.releaseInventoryEvidence.find(
      (entry) => entry.artifactId === activeSha,
    );
    if (inventory) return { bytes: inventory.bytes, digest: inventory.digest };
  }
  return null;
}

/**
 * What was measured before laying a candidate down, and what it was measured
 * against.
 *
 * `servingBytes` is `null` when there is no serving release to measure — the
 * first release on a node. That is stated rather than replaced by a number,
 * because the only honest alternative would be a guess, and a refusal built on
 * a guess stops releases that would have fitted.
 */
interface ReleaseFitEvidence {
  freeBytes: number;
  servingBytes: number | null;
  floorBytes: number;
  /** Which declaration set the floor that was applied. */
  floorDeclaredBy: 'project' | 'node';
}

type ReleaseFitVerdict =
  | { status: 'fits'; evidence: ReleaseFitEvidence }
  | { status: 'undeclared' }
  | { status: 'unmeasurable'; freeBytes: number; floorBytes: number }
  | { status: 'refused'; evidence: ReleaseFitEvidence; detail: string };

export interface ReleaseInventoryOperation {
  id: 'release-tree-inventory';
  durationMs: number;
  bytes: number | null;
  source: 'durable-receipt' | 'measured';
}

type ReleaseFitResult = ReleaseFitVerdict & {
  inventory: ReleaseInventoryOperation | null;
};

function gigabytes(bytes: number): string {
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

/**
 * Whether a release should be started at all on the space this host has left.
 *
 * Measured on a shared production host: 150 GB, 100% used, zero bytes free. A
 * release started anyway, laid down its checkout and build outputs, and the end
 * of the disk was found by the database rather than by the release — Postgres
 * could not write its end-of-recovery checkpoint, panicked, reinitialised and
 * looped for eight minutes. Every application on the machine went down, not
 * only the one being released. A refusal before the first byte is cheaper than
 * a rollback, and incomparably cheaper than that.
 *
 * Two numbers decide it and neither may be taken quietly.
 *
 * The floor is declared, and declared *separately* from `minimumFreeBytes`.
 * That field means "reclaim down to at least this much free"; giving it a
 * second job would start refusing releases for projects that declared it for
 * the first one and never asked for the second. A project that declares no
 * start floor gets `undeclared` and the behaviour it has always had.
 *
 * The cost is measured, never estimated, and the quantity measured is not the
 * size of anything. `servingBytes` is the serving root's *exclusive* bytes —
 * what removing it alone would return, counted by comparing each inode's link
 * count against the links found inside the tree. That is the right predictor
 * for what the next release adds: a comparable release hard-links what already
 * exists and lays down only what does not.
 *
 * Saying it in terms of size would be wrong twice over. The tree is larger than
 * this number, often several times on a host with a package cache, so an
 * operator who reaches for `du` gets a different figure; and the difference is
 * precisely the part a new release will not pay for again. The refusal
 * therefore names what it counted rather than reporting a measurement of size —
 * a sentence that said "the serving release root measures N" shipped for
 * several versions and described exclusivity with a word that means size.
 *
 * It can still be wrong about a release that adds a large dependency, and that
 * is why the refusal states what it measured instead of announcing what will
 * happen.
 */
export function judgeReleaseFit(input: {
  policy: CapacityRetentionPolicy | undefined;
  freeBytes: number;
  servingBytes: number | null;
  /**
   * What the node keeps free regardless of what the project asked for.
   *
   * Applied as the stricter of the two, never as a replacement: a project that
   * declared a larger floor keeps it. A node that declares none changes
   * nothing, which is what every node meant before the field existed.
   */
  nodeFloorBytes?: number;
}): ReleaseFitVerdict {
  const declared = input.policy?.minimumStartFreeBytes;
  const node = input.nodeFloorBytes;
  if (declared === undefined && node === undefined) return { status: 'undeclared' };
  const floorBytes = Math.max(declared ?? 0, node ?? 0);
  const floorDeclaredBy: 'project' | 'node' =
    node !== undefined && node >= (declared ?? 0) ? 'node' : 'project';
  if (input.servingBytes === null) {
    return { status: 'unmeasurable', freeBytes: input.freeBytes, floorBytes };
  }
  const evidence: ReleaseFitEvidence = {
    freeBytes: input.freeBytes,
    servingBytes: input.servingBytes,
    floorBytes,
    floorDeclaredBy,
  };
  if (input.freeBytes - input.servingBytes >= floorBytes) {
    return { status: 'fits', evidence };
  }
  return {
    status: 'refused',
    evidence,
    detail:
      `release-would-not-fit: ${gigabytes(input.freeBytes)} free, a release of this project adds ` +
      `about ${gigabytes(input.servingBytes)} of blocks nothing else already holds — the serving ` +
      `root's tree on disk is larger, and the difference is shared — and this project refuses to ` +
      `start a release that would leave less than ${gigabytes(floorBytes)} free, declared by the ` +
      `${floorDeclaredBy}. Nothing was laid ` +
      'down. Reclaim space or lower the declared start floor; the release is unchanged and can be ' +
      'run again.',
  };
}

/** Said out loud, because the operator reading it is the one who can act. */
export function describeReleaseFit(verdict: ReleaseFitVerdict): string | null {
  if (verdict.status === 'undeclared') return null;
  if (verdict.status === 'unmeasurable') {
    return (
      `→ start floor declared at ${gigabytes(verdict.floorBytes)} with ${gigabytes(verdict.freeBytes)} free, ` +
      'and no serving release to measure a candidate against: proceeding unjudged'
    );
  }
  if (verdict.status === 'refused') return verdict.detail;
  return (
    `✓ ${gigabytes(verdict.evidence.freeBytes)} free; a release here adds about ` +
    `${gigabytes(verdict.evidence.servingBytes ?? 0)} of unshared blocks, leaving at least ` +
    `${gigabytes(verdict.evidence.floorBytes)}`
  );
}

/**
 * The floor the node keeps free for every release, or `undefined` when it declares none.
 *
 * Read from the policy already in scope when the stage runs inside a build-resource context, and
 * from the node profile's neighbour when it does not: two reads of one declaration are two answers
 * to one question, but a stage that has no context still has a node. An artifact delivery runs no
 * build, so its prepare stage is given none, and the floor the node declares for everyone used to be
 * asked of every release path but the one a receiving host takes.
 */
export async function nodeReleaseFloorBytes(input: {
  nodeProfileFile?: string | undefined;
}): Promise<number | undefined> {
  const scope = buildExecution.getStore();
  const policy = scope
    ? scope.policy
    : await readBuildResourcePolicy(
        await resolveHostAppsProfileFile(
          input.nodeProfileFile ? { profileFile: input.nodeProfileFile } : {},
        ),
      );
  return policy?.releaseFloorBytes;
}

export class ReleaseWouldNotFitError extends Error {
  readonly evidence: ReleaseFitEvidence;

  constructor(detail: string, evidence: ReleaseFitEvidence) {
    super(detail);
    this.name = 'ReleaseWouldNotFitError';
    this.evidence = evidence;
  }
}

/**
 * Judge the space before the candidate exists, and refuse there or not at all.
 *
 * Placed after interrupted candidates are reclaimed and before `worktree add`,
 * which is the moment the first byte of a new checkout would be written: a
 * refusal here leaves the host exactly as it found it, with nothing to roll
 * back and nothing to clean up. A project that declares no start floor is not
 * measured at all, so nobody pays for a directory walk they did not ask for.
 */
export async function assertReleaseFits(input: {
  policy: CapacityRetentionPolicy | undefined;
  layout: ReleaseLayout;
  nodeStateRoot?: string;
  /** The node's free-space floor for every release, from `nodeReleaseFloorBytes`. */
  nodeFloorBytes?: number | undefined;
  projectId?: string;
  /**
   * What this release writes, when it can say: a delivered artifact names every file and its
   * length, and the files the serving release already holds are not written again. Stated, it
   * stands where the serving release's unshared blocks are otherwise the prediction.
   */
  writesBytes?: number | undefined;
}): Promise<ReleaseFitResult> {
  const nodeFloorBytes = input.nodeFloorBytes;
  if (input.policy?.minimumStartFreeBytes === undefined && nodeFloorBytes === undefined)
    return { status: 'undeclared', inventory: null };
  const nodeStateRoot = input.nodeStateRoot ?? buildExecution.getStore()?.stateRoot;
  if (!nodeStateRoot) throw new Error('release-disk-node-authority-required');
  const activeSha = await getActiveReleaseSha(input.layout);
  const activeRoot = activeSha ? path.join(input.layout.releasesRoot, activeSha) : null;
  const startedAt = Date.now();
  const stated = input.writesBytes;
  const durable =
    stated === undefined && activeSha
      ? await durableServingBytes(input.layout, activeSha)
      : null;
  const servingBytes =
    stated !== undefined
      ? stated
      : durable
        ? durable.bytes
        : activeRoot && (await pathExists(activeRoot))
          ? (await measureReleaseTreeFootprint(activeRoot)).bytes
          : null;
  const durationMs = Date.now() - startedAt;
  operatorLine(
    stated !== undefined
      ? `→ release-tree inventory: stated by the artifact · ${gigabytes(stated)} to write`
      : `→ release-tree inventory: ${durable ? 'durable-receipt' : 'measured'} · ${durationMs}ms${durable?.digest ? ` · ${durable.digest.slice(0, 12)}` : ''}`,
  );
  /*
   * Free space is what the disk has minus what neighbours already spoke for.
   * Measuring it raw is how two starts that coincide both see room enough for
   * one — the case that actually emptied a shared host.
   */
  const candidateSha = path.basename(input.layout.releaseRoot);
  await ensureRuntimeRoot(input.layout.runtimeRoot);
  const verdict = await admitReleaseDisk({
    stateRoot: nodeStateRoot,
    writeRoot: input.layout.runtimeRoot,
    projectId: input.projectId ?? input.layout.runtimeRoot,
    sha: candidateSha,
    journal: (reaped) => operatorLine(describeReapedReservations(reaped)),
    decide: async (_available, reservedBytes) => {
      // The injected capacity owner also measures under this same lock.
      const { freeBytes } = await measureReleaseCapacity(input.layout.runtimeRoot);
      const result = judgeReleaseFit({
        policy: input.policy,
        freeBytes: Math.max(0, freeBytes - reservedBytes),
        servingBytes,
        ...(nodeFloorBytes === undefined ? {} : { nodeFloorBytes }),
      });
      return { result, bytes: result.status === 'fits' ? servingBytes : null };
    },
  });
  const line = describeReleaseFit(verdict);
  if (line) operatorLine(line);
  if (verdict.status === 'refused') {
    throw new ReleaseWouldNotFitError(verdict.detail, verdict.evidence);
  }
  return {
    ...verdict,
    inventory: {
      id: 'release-tree-inventory',
      durationMs,
      bytes: servingBytes,
      source: durable ? 'durable-receipt' : 'measured',
    },
  };
}
