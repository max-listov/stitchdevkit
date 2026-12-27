import { constants } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import {
  descriptorAccessMode,
  descriptorInfoInode,
  listProcessDescriptors,
  readDescriptorInfo,
  readProcess,
  statDescriptor,
} from '../../../../src/process-descriptors.ts';
import type { OwnedLogSource } from '../../contract/owned-log.ts';
import {
  type RouteLogWriterReceipt,
  RouteLogWriterReceiptSchema,
} from '../../contract/route-logging.ts';
import { listProcessIds, procStatStartTime } from '../../system/proc-fs.ts';
import { grantWriterSearch } from './route-log-directories.ts';

async function verifiedParent(file: string, create: boolean) {
  const parent = path.dirname(file);
  let ancestor = path.parse(parent).root;
  const components = parent.slice(ancestor.length).split(path.sep).filter(Boolean);
  if (components.length > 64) throw new Error('log parent depth limit exceeded');
  for (const component of components) {
    ancestor = path.join(ancestor, component);
    const metadata = await lstatOrNull(ancestor);
    if (!metadata) break;
    if (metadata.isSymbolicLink() || !metadata.isDirectory())
      throw new Error('log parent contains a symlink or non-directory');
  }
  if (create) await mkdirExactMode(parent, { mode: 0o750, recursive: true });
  if ((await realpath(parent)) !== parent)
    throw new Error('log parent contains a symlink');
}

/**
 * Creates only dedicated project sources; shared security is inspected, never rewritten.
 *
 * A project source lives under the node log root, and its writer can reach it there on its own
 * (`grantWriterSearch`), because a reopen is the writer's own open.
 */
export async function prepareRouteLogSources(
  sources: OwnedLogSource[],
  options: { logRoot: string },
): Promise<void> {
  for (const source of sources) {
    await verifiedParent(source.file, source.scope === 'project');
    if (source.scope === 'project')
      await grantWriterSearch({
        file: source.file,
        logRoot: options.logRoot,
        uid: source.uid,
      });
    if (source.scope !== 'project') {
      const metadata = await lstat(source.file);
      if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink !== 1)
        throw new Error('shared log is not a regular file');
      continue;
    }
    const handle = await open(
      source.file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
      source.mode,
    );
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.nlink !== 1)
        throw new Error('project log is not an exclusive regular file');
      await handle.chmod(source.mode);
      if (metadata.uid !== source.uid || metadata.gid !== source.gid)
        await handle.chown(source.uid, source.gid);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

/** A `/proc/<pid>/<name>` record; a process that left reads as empty, a refusal fails the whole inspection. */
async function readProcessText(pid: string, name: string, step: string): Promise<string> {
  const record = await readProcess(() => readFile(`/proc/${pid}/${name}`, 'utf8'));
  if (record.state === 'refused')
    throw new Error(`writer-inspection-permission-denied:${pid}:${step}`);
  return record.state === 'read' ? record.value : '';
}

async function writerOpenInodes(
  signal?: AbortSignal,
  timeoutMs = 10_000,
  writerPids?: number[],
): Promise<Set<string>> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000)
    throw new Error('invalid writer inventory deadline');
  const deadline = Date.now() + timeoutMs;
  const check = () => {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('writer inventory deadline exceeded');
  };
  const result = new Set<string>();
  if (
    writerPids &&
    (writerPids.length > 1024 ||
      writerPids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0))
  )
    throw new Error('invalid explicit writer process inventory');
  const pids = writerPids ? [...new Set(writerPids)].map(String) : await listProcessIds();
  if (pids.length > 16_384) throw new Error('process inventory limit exceeded');
  for (const pid of pids) {
    check();
    const comm = await readProcessText(pid, 'comm', 'comm');
    if (!writerPids && comm.trim() !== 'nginx') continue;
    const identity = await readProcessText(pid, 'stat', 'identity');
    if (!identity) continue;
    const startedAt = procStatStartTime(identity);
    if (!startedAt || !/^\d+$/.test(startedAt))
      throw new Error(`writer-inspection-process-identity-invalid:${pid}`);
    const listing = await listProcessDescriptors(pid);
    if (listing.state === 'refused')
      throw new Error(`writer-inspection-permission-denied:${pid}:fd`);
    const fds = listing.state === 'read' ? listing.value : [];
    if (fds.length > 4096) throw new Error('writer descriptor inventory limit exceeded');
    const opened = new Set<string>();
    for (const fd of fds) {
      /*
       * The flags and the file are two reads, and nginx reopening its logs between them (the
       * rotation this inspects) puts a new file behind the same number: measured, a gate under
       * load read fd 7 of the old log and stat of the new one. That is a reuse, not a forgery,
       * so the pair is read again; a descriptor that never holds still is refused.
       */
      for (let attempt = 1; ; attempt += 1) {
        check();
        const info = await readDescriptorInfo(pid, fd);
        if (info.state === 'refused')
          throw new Error(`writer-inspection-permission-denied:${pid}:fdinfo`);
        if (info.state === 'gone' || !info.value) break;
        if (Buffer.byteLength(info.value) > 65_536)
          throw new Error('writer descriptor information limit exceeded');
        const mode = descriptorAccessMode(info.value);
        if (mode === null)
          throw new Error(`writer-inspection-descriptor-flags-invalid:${pid}:${fd}`);
        if (mode === constants.O_RDONLY) break;
        const metadata = await statDescriptor(pid, fd);
        if (metadata.state === 'refused')
          throw new Error(`writer-inspection-permission-denied:${pid}:descriptor`);
        if (metadata.state !== 'read' || !metadata.value.isFile()) break;
        if (descriptorInfoInode(info.value) === String(metadata.value.ino)) {
          opened.add(`${metadata.value.dev}:${metadata.value.ino}`);
          break;
        }
        if (attempt === DESCRIPTOR_READ_ATTEMPTS)
          throw new Error(`writer-inspection-descriptor-identity-changed:${pid}:${fd}`);
      }
    }
    const currentIdentity = await readProcessText(pid, 'stat', 'identity');
    if (currentIdentity && procStatStartTime(currentIdentity) !== startedAt)
      throw new Error(`writer-inspection-process-identity-changed:${pid}`);
    if (currentIdentity) for (const inode of opened) result.add(inode);
    else if (writerPids) throw new Error(`writer-inspection-process-unavailable:${pid}`);
  }
  return result;
}

/** How many times one descriptor's flags and file are read before a change is refused. */
const DESCRIPTOR_READ_ATTEMPTS = 3;

export async function inspectRouteLogWriters(input: {
  sources: OwnedLogSource[];
  inventorySha256: string;
  capturedAt: string;
  generations?: Record<string, number>;
  retired?: Array<{ device: string; inode: string }>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** PIDs resolved and authorized by the native runtime owner; omitted means nginx only. */
  writerPids?: number[];
}): Promise<RouteLogWriterReceipt> {
  const opened =
    process.platform === 'linux'
      ? await writerOpenInodes(input.signal, input.timeoutMs, input.writerPids)
      : new Set<string>();
  const reasons: string[] = [];
  for (const retired of input.retired ?? []) {
    if (opened.has(`${retired.device}:${retired.inode}`))
      reasons.push('retired-generation-still-open');
  }
  const sources: RouteLogWriterReceipt['sources'] = [];
  for (const source of input.sources) {
    try {
      await verifiedParent(source.file, false);
      const metadata = await lstat(source.file);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1)
        throw new Error('source is not an ordinary file');
      const mode = metadata.mode & 0o777;
      const reopenVerified = opened.has(`${metadata.dev}:${metadata.ino}`);
      if (!reopenVerified) reasons.push(`writer-not-open:${source.sourceId}`);
      if (
        mode !== source.mode ||
        metadata.uid !== source.uid ||
        metadata.gid !== source.gid
      )
        reasons.push(`writer-permission-mismatch:${source.sourceId}`);
      sources.push({
        sourceId: source.sourceId,
        file: source.file,
        device: `${metadata.dev}`,
        inode: `${metadata.ino}`,
        bytes: metadata.size,
        generation: input.generations?.[source.sourceId] ?? 0,
        mode,
        uid: metadata.uid,
        gid: metadata.gid,
        reopenVerified,
      });
    } catch (error) {
      reasons.push(
        `writer-unavailable:${source.sourceId}:${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return RouteLogWriterReceiptSchema.parse({
    schema: 'route-log-writer-receipt/v1',
    inventorySha256: input.inventorySha256,
    capturedAt: input.capturedAt,
    sources,
    status: reasons.length === 0 ? 'verified' : 'unresolved',
    reasons,
  });
}
