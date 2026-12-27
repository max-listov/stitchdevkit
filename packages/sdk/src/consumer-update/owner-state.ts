import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  createManagedFileBoundary,
  type ExclusiveLockOptions,
  ManagedFileError,
  writeFileAtomic,
} from 'stitchkit/files';
import { z } from 'zod';
import { sleepAbortable } from '../abortable-sleep.ts';
import { canonicalDigest } from '../canonical-json.ts';
import { machineFolders } from '../devkit-folders.ts';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { fileSha256 } from '../file-sha256.ts';
import { isMissing } from '../fs-presence.ts';
import { Sha256HexSchema } from '../wire-primitives.ts';
import {
  LEASE_INVENTORY_MAX,
  OWNER_LOCK_TIMEOUT_MS,
  OWNER_RECORD_MAX_BYTES,
} from './budgets.ts';
import {
  type ConsumerUpdateController,
  ConsumerUpdateControllerSchema,
  type ConsumerUpdateLaunchIntent,
  ConsumerUpdateLaunchIntentSchema,
  type ConsumerUpdateLease,
  ConsumerUpdateLeaseSchema,
} from './owner-contract.ts';

/** Test seams belong to the owning module; neither CLI nor remote input carries them. */
export interface ConsumerUpdateOwnerContext {
  stateRoot?: string;
  controllerBin?: string;
  heartbeatIntervalMs?: number;
  admissionWaitMs?: number;
  signal?: AbortSignal;
  profileInput?: {
    platform?: NodeJS.Platform;
    homeDirectory?: string;
    targetRoot?: string;
  };
}

/** The consumer's update lock, relative to the consumer root: one file, held by the owning worker for its whole transaction. */
export const CONSUMER_UPDATE_LOCK_FILE = '.devkit/update.lock';

export function consumerUpdateLockPath(consumerRoot: string): string {
  return path.join(consumerRoot, CONSUMER_UPDATE_LOCK_FILE);
}

/**
 * How every holder takes the consumer lock. Age grants nothing: a lock file with no exact
 * owner is retained rather than reclaimed (`ownerlessGraceMs: null`), and only an owner whose
 * process is provably gone is replaced. The lock is private to its owner (mode 0600).
 */
export const CONSUMER_UPDATE_LOCK_OPTIONS = {
  label: 'owning consumer suite update',
  timeoutMs: OWNER_LOCK_TIMEOUT_MS,
  ownerlessGraceMs: null,
  mode: 0o600,
} satisfies ExclusiveLockOptions;

// program-folder: every version on the Mac holds an update of a project by the same lock.
function consumerUpdateOwnerStateRoot(): string {
  return process.platform === 'darwin'
    ? path.join(homedir(), 'Library/Application Support/StitchDevKit/consumer-updates')
    : path.join(machineFolders().data, 'consumer-updates');
}

export function consumerUpdateOwnerDirectory(
  context: ConsumerUpdateOwnerContext = {},
): string {
  return path.resolve(context.stateRoot ?? consumerUpdateOwnerStateRoot());
}

/**
 * What the node recorded about the program that runs a consumer update, against what is installed now.
 *
 * `stale` is the one state the node itself can repair: the controller is the one it recorded and the
 * worker runtime at its recorded path is another file, which is what replacing Bun does. The record is
 * written only by the node installer, so a runtime swapped under a consumer's feet stays refused until
 * the installer, which runs as the node, records the one it was started with.
 */
type InstalledConsumerUpdateController =
  | { status: 'current'; descriptor: ConsumerUpdateController }
  | {
      status: 'stale';
      descriptor: ConsumerUpdateController;
      /** The runtime at the recorded path, as it is now. */
      actualDigest: string;
      detail: string;
    };

export async function inspectInstalledConsumerUpdateController(
  context: ConsumerUpdateOwnerContext = {},
): Promise<InstalledConsumerUpdateController> {
  context.signal?.throwIfAborted();
  const descriptor = ConsumerUpdateControllerSchema.parse(
    await readOwnerRecord('controller.json', context),
  );
  const bin =
    context.controllerBin ??
    (process.platform === 'darwin'
      ? path.join(homedir(), '.local/bin/devkit')
      : '/usr/local/bin/devkit');
  const executable = await realpath(bin);
  const hashOptions = context.signal ? { signal: context.signal } : undefined;
  if (
    executable !== descriptor.executable ||
    (await fileSha256(executable, hashOptions)) !== descriptor.digest
  )
    throw new Error('Consumer update controller installed executable or digest refused');
  const workerExecutable = await realpath(descriptor.workerExecutable);
  if (
    workerExecutable !== descriptor.workerExecutable ||
    !(await lstat(workerExecutable)).isFile()
  )
    throw new Error('Consumer update independently installed worker runtime refused');
  const actualDigest = await fileSha256(workerExecutable, hashOptions);
  if (actualDigest === descriptor.workerExecutableDigest)
    return { status: 'current', descriptor };
  return {
    status: 'stale',
    descriptor,
    actualDigest,
    detail: `${descriptor.workerExecutable} is ${actualDigest.slice(0, 12)} and the node recorded ${descriptor.workerExecutableDigest.slice(0, 12)}: the runtime was replaced after the node installed. \`devkit update\` on the node installs the current release again and records the runtime now in place`,
  };
}

export async function readInstalledConsumerUpdateController(
  context: ConsumerUpdateOwnerContext = {},
) {
  const inspected = await inspectInstalledConsumerUpdateController(context);
  if (inspected.status === 'stale')
    throw new Error(
      `Consumer update independently installed worker runtime refused: ${inspected.detail}`,
    );
  return inspected.descriptor;
}

export async function ownerFileIdentity(file: string, directory = false) {
  const metadata = await lstat(file, { bigint: true });
  if (
    metadata.isSymbolicLink() ||
    (directory ? !metadata.isDirectory() : !metadata.isFile()) ||
    (!directory && metadata.nlink !== 1n)
  )
    throw new Error('Consumer update owner file identity is not regular');
  return { device: String(metadata.dev), inode: String(metadata.ino) };
}

/**
 * How many times a read that met a replacement reopens the record. Every record is written by
 * atomic replacement, so a changed descriptor means a writer published a newer whole record and
 * the next open reads it; three reopens lost to a writer publishing in a tight loop in about one
 * read in 250 (measured: 25 of 6123 reads against two writers), sixteen leave nothing measurable.
 */
export const OWNER_RECORD_REOPENS_AFTER_REPLACEMENT = 15;

/**
 * How long a reader waits for an exclusive publication to drop its staging link. The writer links
 * the record and unlinks the staging name in consecutive system calls; a writer descheduled between
 * them on a loaded host leaves the record doubly linked for milliseconds, never for a second.
 */
const STAGING_LINK_WINDOW_MS = 1_000;

export async function readOwnerRecord(
  relative: string,
  context: ConsumerUpdateOwnerContext = {},
  createBoundary = createManagedFileBoundary,
): Promise<unknown> {
  const boundary = await createBoundary({
    root: consumerUpdateOwnerDirectory(context),
    maxReadBytes: OWNER_RECORD_MAX_BYTES,
  });
  // Replacement can retire an inode; exclusive publication can briefly retain
  // its staging hardlink. A replaced record is reopened up to the budget above, a
  // record still held by its staging link until the writer's next step has had
  // STAGING_LINK_WINDOW_MS to land; only a single-linked snapshot is decoded.
  const stagingDeadline = performance.now() + STAGING_LINK_WINDOW_MS;
  for (let attempt = 0; ; attempt++) {
    context.signal?.throwIfAborted();
    try {
      const record = await boundary.read(relative, {
        rejectSymlinks: true,
        observe: true,
        stable: true,
        ...(context.signal ? { signal: context.signal } : {}),
      });
      const observation = record.observation;
      if (!observation) throw new Error('Consumer update owner observation missing');
      if (observation.nlink === 0)
        throw new ManagedFileError(
          'FILE_CHANGED',
          'Consumer update owner record retired',
        );
      if (observation.nlink === 2 && performance.now() < stagingDeadline) {
        // sleeps: the staging link is removed by the writer's next system call, which a loaded host can delay; there is no event to wait on across processes.
        await sleepAbortable(5, context.signal);
        continue;
      }
      if (observation.nlink !== 1)
        throw new ManagedFileError(
          'FILE_UNSAFE_LINK',
          'Consumer update owner record has multiple links',
        );
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes));
    } catch (error) {
      if (
        !(error instanceof ManagedFileError) ||
        error.code !== 'FILE_CHANGED' ||
        attempt >= OWNER_RECORD_REOPENS_AFTER_REPLACEMENT
      )
        throw error;
    }
  }
}

export async function writeOwnerRecord(
  relative: string,
  value: unknown,
  context: ConsumerUpdateOwnerContext = {},
  replace = true,
): Promise<void> {
  const root = consumerUpdateOwnerDirectory(context);
  await mkdirExactMode(root, { recursive: true, mode: 0o700 });
  const metadata = await lstat(root);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== process.geteuid?.() ||
    (metadata.mode & 0o022) !== 0
  )
    throw new Error('Consumer update owner state directory is unsafe');
  const target = path.join(root, relative);
  await writeFileAtomic(target, `${JSON.stringify(value)}\n`, {
    replace,
    mode: 0o600,
    durability: 'directory',
  });
}

export function launchRecord(launchId: string): string {
  return `${z.uuid().parse(launchId)}.launch.json`;
}
export function leaseRecord(launchId: string): string {
  return `${z.uuid().parse(launchId)}.lease.json`;
}
export function admissionRecord(launchId: string): string {
  return `${z.uuid().parse(launchId)}.admission.json`;
}
export function targetRecord(launchId: string): string {
  return `${z.uuid().parse(launchId)}.target.json`;
}

export async function readConsumerUpdateLaunchIntent(
  launchId: string,
  context: ConsumerUpdateOwnerContext = {},
): Promise<ConsumerUpdateLaunchIntent> {
  return ConsumerUpdateLaunchIntentSchema.parse(
    await readOwnerRecord(launchRecord(launchId), context),
  );
}

export async function readConsumerUpdateLease(
  launchId: string,
  context: ConsumerUpdateOwnerContext = {},
): Promise<ConsumerUpdateLease | null> {
  try {
    return ConsumerUpdateLeaseSchema.parse(
      await readOwnerRecord(leaseRecord(launchId), context),
    );
  } catch (error) {
    if (isMissingOwnerRecord(error)) return null;
    throw error;
  }
}

export function isMissingOwnerRecord(error: unknown): boolean {
  return (
    isMissing(error) ||
    (error instanceof Error && 'code' in error && error.code === 'FILE_NOT_FOUND')
  );
}

export async function listConsumerUpdateLeases(
  context: ConsumerUpdateOwnerContext = {},
): Promise<ConsumerUpdateLease[]> {
  const names = await readdir(consumerUpdateOwnerDirectory(context)).catch(
    (error: unknown) => {
      if (isMissingOwnerRecord(error)) return [];
      throw error;
    },
  );
  const leases = [];
  for (const name of names.filter((entry) =>
    /^[a-f0-9-]{36}\.lease\.json$/.test(entry),
  )) {
    if (leases.length >= LEASE_INVENTORY_MAX)
      throw new Error('Consumer update owner lease inventory budget exceeded');
    const lease = ConsumerUpdateLeaseSchema.parse(await readOwnerRecord(name, context));
    if (name !== leaseRecord(lease.launch.launchId))
      throw new Error('Consumer update lease name disagrees with launch');
    leases.push(lease);
  }
  return leases;
}

const PolicySchema = z.strictObject({
  schema: z.literal('consumer-update-cutover-policy/v1'),
  consumerRoot: z.string().startsWith('/'),
  rootIdentity: z.strictObject({ device: z.string(), inode: z.string() }),
  supportedMutatorRevision: Sha256HexSchema,
  revision: z.uuid(),
});
function policyRecord(intent: ConsumerUpdateLaunchIntent): string {
  return `${canonicalDigest({ root: intent.consumerRoot, identity: intent.rootIdentity })}.policy.json`;
}
export async function establishConsumerUpdatePolicy(
  intent: ConsumerUpdateLaunchIntent,
  context: ConsumerUpdateOwnerContext = {},
): Promise<void> {
  await writeOwnerRecord(
    policyRecord(intent),
    PolicySchema.parse({
      schema: 'consumer-update-cutover-policy/v1',
      consumerRoot: intent.consumerRoot,
      rootIdentity: intent.rootIdentity,
      supportedMutatorRevision: intent.updaterDigest,
      revision: randomUUID(),
    }),
    context,
  );
}
export async function assertConsumerUpdatePolicy(
  intent: ConsumerUpdateLaunchIntent,
  context: ConsumerUpdateOwnerContext = {},
): Promise<void> {
  const policy = PolicySchema.parse(await readOwnerRecord(policyRecord(intent), context));
  if (
    policy.consumerRoot !== intent.consumerRoot ||
    canonicalDigest(policy.rootIdentity) !== canonicalDigest(intent.rootIdentity) ||
    policy.supportedMutatorRevision !== intent.updaterDigest
  )
    throw new Error('Consumer update supported entrypoint cutover policy refused');
}

export async function removeOwnerRecord(
  relative: string,
  context: ConsumerUpdateOwnerContext = {},
): Promise<void> {
  await rm(path.join(consumerUpdateOwnerDirectory(context), relative), { force: true });
}
