import { readdir, readFile, readlink, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, readProcess } from '../../../src/index.ts';
import {
  procStatExited,
  procStatProcessGroup,
  procStatStartTime,
} from '../system/proc-fs.ts';
import {
  ResourceDecimalSchema,
  ResourcePidSchema,
  type ResourceProcess,
  ResourceProcessSchema,
  type ResourceScope,
  ResourceScopeSchema,
  refusePm2Resource,
} from './pm2-resource-contract.ts';

const CGROUP_ROOT = '/sys/fs/cgroup';
const MAX_SCOPE_DIRECTORIES = 1024;
const MAX_SCOPE_PROCESSES = 16384;
export interface ResourceScopeSnapshot {
  identity: ResourceScope;
  records: ResourceProcess[];
  listedPids: number[];
}

async function cgroupPath(pid: number) {
  const lines = (await readFile(`/proc/${pid}/cgroup`, 'utf8')).trim().split('\n');
  const unified = lines.find((line) => line.startsWith('0::'));
  if (!unified || lines.length !== 1) refusePm2Resource('cgroup-v2-unavailable');
  return ResourceScopeSchema.shape.path.parse(unified.slice(3));
}

async function scopeIdentity(scopePath: string): Promise<ResourceScope> {
  if ((await statfs(CGROUP_ROOT)).type !== 0x63677270)
    refusePm2Resource('cgroup-v2-unavailable');
  const [directory, cgroupNamespace, mountNamespace] = await Promise.all([
    stat(path.join(CGROUP_ROOT, scopePath), { bigint: true }),
    readlink('/proc/self/ns/cgroup'),
    readlink('/proc/self/ns/mnt'),
  ]);
  if (!directory.isDirectory()) refusePm2Resource('cgroup-not-directory');
  return ResourceScopeSchema.parse({
    path: scopePath,
    device: directory.dev.toString(),
    inode: directory.ino.toString(),
    cgroupNamespace,
    mountNamespace,
  });
}

export async function assertResourceScopeIdentity(scope: ResourceScope) {
  try {
    if (canonicalJson(await scopeIdentity(scope.path)) !== canonicalJson(scope))
      refusePm2Resource('cgroup-identity-changed');
  } catch (cause) {
    refusePm2Resource('cgroup-identity-unavailable', cause);
  }
}

/** The inherited subtree includes nested cgroups; a partial or changing census never means empty. */
export async function resourceScopeSnapshot(
  scope: ResourceScope,
): Promise<ResourceScopeSnapshot> {
  try {
    await assertResourceScopeIdentity(scope);
    const pending = [path.join(CGROUP_ROOT, scope.path)];
    const directories: Array<{ path: string; device: bigint; inode: bigint }> = [];
    const ids = new Set<number>();
    while (pending.length) {
      const directory = pending.pop();
      if (!directory) refusePm2Resource('cgroup-census-invalid');
      if (directories.length >= MAX_SCOPE_DIRECTORIES)
        refusePm2Resource('cgroup-census-limit');
      const identity = await stat(directory, { bigint: true });
      directories.push({ path: directory, device: identity.dev, inode: identity.ino });
      const text = await readFile(path.join(directory, 'cgroup.procs'), 'utf8');
      for (const id of text.trim().split('\n').filter(Boolean)) {
        ResourceDecimalSchema.parse(id);
        ids.add(ResourcePidSchema.parse(Number(id)));
        if (ids.size > MAX_SCOPE_PROCESSES) refusePm2Resource('cgroup-census-limit');
      }
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) refusePm2Resource('cgroup-census-symlink');
        if (entry.isDirectory()) pending.push(path.join(directory, entry.name));
      }
    }
    const records: ResourceProcess[] = [];
    for (const pid of ids) {
      const result = await readProcess(() => readFile(`/proc/${pid}/stat`, 'utf8'));
      if (result.state === 'gone') continue;
      if (result.state !== 'read') refusePm2Resource('cgroup-process-unreadable');
      const text = result.value;
      if (!text.startsWith(`${pid} (`) || text.lastIndexOf(')') < 0)
        refusePm2Resource('cgroup-process-invalid');
      if (procStatExited(text)) continue;
      const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
      const membership = await readProcess(() => cgroupPath(pid));
      if (membership.state === 'gone') continue;
      if (membership.state !== 'read') refusePm2Resource('cgroup-membership-unavailable');
      if (
        membership.value !== scope.path &&
        !membership.value.startsWith(`${scope.path === '/' ? '' : scope.path}/`)
      )
        refusePm2Resource('cgroup-membership-changed');
      records.push(
        ResourceProcessSchema.parse({
          pid,
          parentPid: Number(fields[1]),
          processGroupId: Number(procStatProcessGroup(text)),
          sessionId: Number(fields[3]),
          startId: procStatStartTime(text),
          command: text.slice(text.indexOf('(') + 1, text.lastIndexOf(')')).slice(0, 64),
          exited: false,
        }),
      );
    }
    for (const directory of directories) {
      const current = await stat(directory.path, { bigint: true });
      if (current.dev !== directory.device || current.ino !== directory.inode)
        refusePm2Resource('cgroup-identity-changed');
    }
    await assertResourceScopeIdentity(scope);
    return {
      identity: scope,
      records: records.sort((a, b) => a.pid - b.pid),
      listedPids: [...ids].sort((a, b) => a - b),
    };
  } catch (cause) {
    refusePm2Resource('cgroup-census-unavailable', cause);
  }
}

/** The scope belongs to the predecessor's kernel membership, never the release command's cgroup. */
export async function captureResourceScope(pid: number): Promise<ResourceScopeSnapshot> {
  try {
    const scope = await scopeIdentity(await cgroupPath(pid));
    if (
      (await readlink(`/proc/${pid}/ns/cgroup`)) !== scope.cgroupNamespace ||
      (await readlink(`/proc/${pid}/ns/mnt`)) !== scope.mountNamespace
    )
      refusePm2Resource('cgroup-namespace-mismatch');
    const snapshot = await resourceScopeSnapshot(scope);
    if (
      !snapshot.records.some((record) => record.pid === pid) ||
      (await cgroupPath(pid)) !== scope.path
    )
      refusePm2Resource('cgroup-leader-unproven');
    return snapshot;
  } catch (cause) {
    refusePm2Resource('cgroup-capture-unavailable', cause);
  }
}
