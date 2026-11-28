import { lstat, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, probeProcessOwner } from 'stitchkit/process';
import { canonicalDigest } from '../canonical-json.ts';
import { isMissing } from '../fs-presence.ts';
import {
  descriptorAccessMode,
  listProcessDescriptors,
  readDescriptorInfo,
  statDescriptor,
} from '../process-descriptors.ts';
import { DESCRIPTOR_INVENTORY_MAX, NATIVE_ARGV_MAX_BYTES } from './budgets.ts';
import type {
  ConsumerUpdateLaunchIntent,
  ConsumerUpdateLease,
} from './owner-contract.ts';
import { darwinHoldsFile, readDarwinProcess } from './owner-native-darwin.ts';
import { consumerUpdateLockPath, ownerFileIdentity } from './owner-state.ts';

interface NativeConsumerProcess {
  pid: number;
  parentPid: number;
  argv: string[];
  cwd: string;
  executable: string;
}
export async function consumerProcessInstance(pid: number) {
  const observation = await observeProcessInstance(pid);
  if (observation.state !== 'observed')
    throw new Error(`Consumer updater process instance unavailable for pid ${pid}`, {
      cause: observation.cause,
    });
  return { pid, instance: observation.instance };
}
export async function assertConsumerProcessInstance(
  recorded: ConsumerUpdateLease['worker'],
): Promise<void> {
  const owner = await probeProcessOwner(recorded.pid, recorded.instance);
  if (owner.identity !== 'matched' || owner.liveness !== 'alive')
    throw new Error('Consumer updater process lifetime refused', { cause: owner.cause });
}
export async function readNativeConsumerProcess(
  pid: number,
): Promise<NativeConsumerProcess> {
  if (process.platform === 'darwin') return readDarwinProcess(pid);
  if (process.platform !== 'linux')
    throw new Error('Consumer updater native ownership supports Linux and macOS');
  const [record, cmdline, cwd, executable] = await Promise.all([
    readFile(`/proc/${pid}/stat`, 'utf8'),
    readFile(`/proc/${pid}/cmdline`),
    readlink(`/proc/${pid}/cwd`),
    readlink(`/proc/${pid}/exe`),
  ]);
  const fields = record
    .slice(record.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/);
  const parentPid = Number(fields[1]);
  if (!Number.isInteger(parentPid) || parentPid < 0)
    throw new Error('Consumer updater parent evidence incomplete');
  if (cmdline.byteLength > NATIVE_ARGV_MAX_BYTES || cmdline.at(-1) !== 0)
    throw new Error('Consumer updater native argv shape refused');
  return {
    pid,
    parentPid,
    argv: new TextDecoder('utf-8', { fatal: true })
      .decode(cmdline)
      .slice(0, -1)
      .split('\0'),
    cwd,
    executable,
  };
}

export async function assertConsumerHeldLock(lease: ConsumerUpdateLease): Promise<void> {
  const lockPath = consumerUpdateLockPath(lease.launch.consumerRoot);
  if (
    canonicalDigest(await ownerFileIdentity(lockPath)) !==
    canonicalDigest(lease.lockIdentity)
  )
    throw new Error('Consumer updater lock pathname inode drift refused');
  let held = false;
  if (process.platform === 'darwin')
    held = await darwinHoldsFile(lease.worker.pid, lease.lockIdentity);
  else if (process.platform === 'linux') {
    const listing = await listProcessDescriptors(lease.worker.pid);
    if (listing.state !== 'read')
      throw new Error(`Consumer updater worker descriptors are ${listing.state}`);
    const descriptors = listing.value;
    if (descriptors.length > DESCRIPTOR_INVENTORY_MAX)
      throw new Error('Consumer updater descriptor budget exceeded');
    for (const descriptor of descriptors) {
      const metadata = await statDescriptor(lease.worker.pid, descriptor);
      // A descriptor closed since the listing holds nothing; a refusal is not evidence of absence.
      if (metadata.state === 'gone') continue;
      if (metadata.state === 'refused')
        throw new Error(`Consumer updater descriptor read refused: ${metadata.code}`);
      if (
        String(metadata.value.dev) !== lease.lockIdentity.device ||
        String(metadata.value.ino) !== lease.lockIdentity.inode
      )
        continue;
      const info = await readDescriptorInfo(lease.worker.pid, descriptor);
      if (info.state === 'gone') continue;
      if (info.state === 'refused')
        throw new Error(`Consumer updater descriptor read refused: ${info.code}`);
      const mode = descriptorAccessMode(info.value);
      if (mode !== null && mode !== 0) held = true;
    }
  } else throw new Error('Consumer updater held descriptor source unavailable');
  if (!held)
    throw new Error(
      'Consumer updater lock descriptor is not held by the admitted worker',
    );
}

export async function assertConsumerRootIdentity(
  intent: ConsumerUpdateLaunchIntent,
): Promise<void> {
  if (
    canonicalDigest(await ownerFileIdentity(intent.consumerRoot, true)) !==
    canonicalDigest(intent.rootIdentity)
  )
    throw new Error('Consumer update root inode drift refused');
  const devkitDir = await lstat(path.join(intent.consumerRoot, '.devkit')).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (devkitDir && (!devkitDir.isDirectory() || devkitDir.isSymbolicLink()))
    throw new Error('Consumer update state directory is unsafe');
}
