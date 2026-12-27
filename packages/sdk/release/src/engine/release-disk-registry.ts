import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  createManagedFileBoundary,
  isAtomicStagingName,
  sweepAtomicStaging,
} from 'stitchkit/files';
import { ProcessInstanceSchema, probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';

const ReservationSchema = z.strictObject({
  schemaVersion: z.literal(3),
  claimId: z.uuid(),
  projectId: z.string().min(1),
  attemptId: z.uuid(),
  filesystem: z.string().min(1),
  sha: GitShaSchema,
  bytes: z.number().int().nonnegative(),
  pid: z.number().int().positive(),
  process: ProcessInstanceSchema,
  reservedAt: UtcInstantSchema,
});
type ReleaseDiskReservation = z.infer<typeof ReservationSchema>;
const RELEASE_DISK_RESERVATION_SCHEMA_VERSION = 3;
export const RELEASE_DISK_RESERVATIONS = 'release-disk-reservations';

/** Dead claims are reclaimed on every admission, so a registry this large is not residue but a leak. */
const REGISTRY_ENTRY_BUDGET = 4096;
const CLAIM_READ_BYTES = 16_384;
const CLAIM_FILE = /^[0-9a-f-]{36}\.json$/;
/**
 * A staging file younger than this may belong to a writer in flight. The admission lock is per
 * filesystem and the registry is shared by all of them, so the lock a reaper holds does not
 * exclude a writer admitting on another filesystem. A write finishes in milliseconds; a file
 * this old is residue of a writer that died.
 */
const STAGING_RESIDUE_AGE_MS = 10 * 60_000;

export function registryRoot(stateRoot: string): string {
  return path.join(stateRoot, RELEASE_DISK_RESERVATIONS);
}
export function claimFile(stateRoot: string, claimId: string): string {
  return path.join(registryRoot(stateRoot), `${claimId}.json`);
}
export function newReservation(
  claim: Omit<ReleaseDiskReservation, 'schemaVersion'>,
): ReleaseDiskReservation {
  return ReservationSchema.parse({
    schemaVersion: RELEASE_DISK_RESERVATION_SCHEMA_VERSION,
    ...claim,
  });
}
async function readClaimDocument(file: string): Promise<unknown> {
  const boundary = await createManagedFileBoundary({
    root: path.dirname(file),
    maxReadBytes: CLAIM_READ_BYTES,
  });
  const value = await boundary.read(path.basename(file), {
    rejectSymlinks: true,
    stable: true,
    singleLink: true,
  });
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.bytes));
}
/** A claim this suite wrote: the strict current schema, no leniency. */
export async function readClaim(file: string): Promise<ReleaseDiskReservation> {
  return ReservationSchema.parse(await readClaimDocument(file));
}

async function listRegistry(stateRoot: string): Promise<string[]> {
  return readdir(registryRoot(stateRoot)).catch((cause: NodeJS.ErrnoException) => {
    if (isMissing(cause)) return [];
    throw new Error('release-disk-registry-unavailable', { cause });
  });
}
/** A claim of the current schema; any other claim is refused by name. */
async function readRegistryClaim(
  stateRoot: string,
  entry: string,
): Promise<ReleaseDiskReservation> {
  const document = await readClaimDocument(path.join(registryRoot(stateRoot), entry));
  const parsed = ReservationSchema.safeParse(document);
  if (!parsed.success)
    throw new Error(`release-disk-claim-unreadable: ${entry}`, { cause: parsed.error });
  if (entry !== `${parsed.data.claimId}.json`)
    throw new Error('release-disk-claim-address-mismatch');
  return parsed.data;
}
async function holdsNothing(claim: ReleaseDiskReservation): Promise<boolean> {
  return (await probeProcessOwner(claim.pid, claim.process)).liveness === 'gone';
}

/** Unknown owners retain capacity; only published proof of death releases it. */
export async function outstandingReservedBytes(input: {
  stateRoot: string;
  filesystem?: string;
  excludeClaimId?: string;
}): Promise<{ bytes: number; live: ReleaseDiskReservation[]; stale: number }> {
  const entries = await listRegistry(input.stateRoot);
  if (entries.length > REGISTRY_ENTRY_BUDGET)
    throw new Error('release-disk-registry-budget-exceeded');
  const live: ReleaseDiskReservation[] = [];
  let stale = 0;
  for (const entry of entries) {
    if (isAtomicStagingName(entry)) continue;
    if (!CLAIM_FILE.test(entry))
      throw new Error('release-disk-registry-cutover-required');
    const claim = await readRegistryClaim(input.stateRoot, entry);
    if (await holdsNothing(claim)) {
      stale++;
      continue;
    }
    if (
      claim.claimId === input.excludeClaimId ||
      (input.filesystem !== undefined && claim.filesystem !== input.filesystem)
    )
      continue;
    live.push(claim);
  }
  const bytes = live.reduce((sum, claim) => sum + claim.bytes, 0);
  if (!Number.isSafeInteger(bytes)) throw new Error('release-disk-reservation-overflow');
  return { bytes, live, stale };
}

export interface ReapedReservations {
  /** Claims whose owner process is provably gone. */
  claims: string[];
  /** Unpublished `writeFileAtomic` staging files left by a writer killed mid-write. */
  staging: string[];
}

/**
 * Removes what a crashed writer left behind: claims whose owner is provably gone and
 * staging files that never became claims. A staging file counts as residue only once it is
 * older than `STAGING_RESIDUE_AGE_MS`, because a writer on another filesystem holds a
 * different admission lock. Unknown owners, young staging files and foreign files stay.
 */
export async function reapDeadReservations(
  stateRoot: string,
): Promise<ReapedReservations> {
  const reaped: ReapedReservations = { claims: [], staging: [] };
  const entries = await listRegistry(stateRoot);
  reaped.staging = await sweepAtomicStaging({
    directory: registryRoot(stateRoot),
    olderThanMs: STAGING_RESIDUE_AGE_MS,
  });
  for (const entry of entries) {
    const file = path.join(registryRoot(stateRoot), entry);
    if (CLAIM_FILE.test(entry)) {
      const claim = await readRegistryClaim(stateRoot, entry);
      if (!(await holdsNothing(claim))) continue;
      await unlink(file);
      reaped.claims.push(claim.claimId);
    }
  }
  return reaped;
}

export function describeReapedReservations(reaped: ReapedReservations): string {
  return `→ disk reservations reclaimed: ${reaped.claims.length} dead-owner claim(s) [${reaped.claims.join(', ')}], ${reaped.staging.length} unfinished write(s) [${reaped.staging.join(', ')}]`;
}
