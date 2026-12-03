import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { type ProcessInstance, probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { BoundedFileReadError, readBoundedRegularBytes } from './bounded-file.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import {
  isMissing,
  lstatOrNull,
  orNullWhenAbsent,
  readTextOrNull,
} from './fs-presence.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
} from './node-target-root.ts';
import { osAccountOf } from './os-account.ts';
import {
  computeRunHistoryKey,
  type NodeRunProgress,
  NodeRunProgressSchema,
  parseRunProgressEnvironment,
  RUN_PROGRESS_DISABLED,
  RUN_PROGRESS_ENVIRONMENT,
  RUN_PROGRESS_RETENTION_MS,
  type RunProgressEnvironment,
  type RunProgressFile,
  RunProgressFileSchema,
  type RunProgressHistoryFile,
  RunProgressHistoryFileSchema,
  type RunProgressUnavailableReason,
  type RunProgressVisibility,
} from './run-progress-contract.ts';

const MAX_PROGRESS_FILE_BYTES = 1_048_576;
const MAX_RETAINED_COMPLETED = 64;
const HISTORY_DIRECTORY = 'history';
const UUID_SCHEMA = z.uuid();

/**
 * Typed failure thrown by the strict progress reader so `readNodeRunProgress()` can classify
 * unreadable storage, malformed records and unavailable process probes without string matching.
 */
export class RunProgressReadError extends Error {
  constructor(
    readonly reason: RunProgressUnavailableReason,
    readonly detail: string,
    cause?: unknown,
  ) {
    super(`${reason}: ${detail}`, { cause });
    this.name = 'RunProgressReadError';
  }
}

export function runProgressModes(visibility: RunProgressVisibility): {
  directory: number;
  file: number;
} {
  if (visibility === 'group') {
    return {
      directory: process.platform === 'linux' ? 0o2770 : 0o770,
      file: 0o640,
    };
  }
  return { directory: 0o700, file: 0o600 };
}

/** Resolve the current OS account's real (unrooted) run-progress directory. */
async function realAccountRunProgressRoot(): Promise<string> {
  const uid = process.geteuid?.();
  if (uid === undefined) {
    throw new RunProgressReadError(
      'store-unreadable',
      'cannot resolve OS account without effective UID',
    );
  }
  const { home } = await osAccountOf(uid).catch((cause: unknown) => {
    throw new RunProgressReadError(
      'store-unreadable',
      `cannot resolve account home for uid ${uid}`,
      cause,
    );
  });
  return path.join(home, '.local', 'state', 'stitchdevkit', 'run-progress');
}

/** Account-local progress root used on unmanaged hosts beside `named-runs`, rooted under `DEVKIT_NODE_ROOT` when staged. */
export async function accountRunProgressRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<string> {
  const realRoot = await realAccountRunProgressRoot();
  const targetRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined
      ? path.resolve(environment[NODE_ROOT_ENVIRONMENT])
      : '/';
  return targetRoot === '/' ? realRoot : path.join(targetRoot, realRoot.slice(1));
}

const MinimalNodeEnvelopeSchema = z.object({
  schema: z.literal('node-run-envelope/v2'),
  policy: z.object({
    admissionRoot: z.string().min(1).optional(),
  }),
});

const MinimalNodeProfileSchema = z.object({
  stateRoot: z.string().min(1),
});

const MinimalNodeQueuePolicySchema = z.object({
  schema: z.literal('node-run-queue/v1'),
  stateRoot: z.string().startsWith('/').optional(),
});

async function readOptionalHostConfig(file: string): Promise<string | null> {
  // tolerates: optional host config may be absent or unreadable in restricted environments; remaining host roots still apply.
  return readTextOrNull(file).catch(() => null);
}

/** Resolve the ambient host's real run-progress roots so `DEVKIT_REFUSE_REAL_NODE_ROOT=1` blocks leaks to any of them. */
async function hostRunProgressRoots(): Promise<Set<string>> {
  const roots = new Set<string>();
  // tolerates: account lookup may fail in restricted environments; remaining host roots still apply.
  const accountRoot = await realAccountRunProgressRoot().catch(() => null);
  if (accountRoot !== null) {
    roots.add(path.resolve(accountRoot));
    const accountStateDir = path.dirname(accountRoot);
    const localQueuePolicy = await readOptionalHostConfig(
      path.join(accountStateDir, 'run-queue-policy.json'),
    );
    if (localQueuePolicy !== null) {
      try {
        const parsed = MinimalNodeQueuePolicySchema.safeParse(
          JSON.parse(localQueuePolicy),
        );
        if (parsed.success && parsed.data.stateRoot) {
          roots.add(path.resolve(parsed.data.stateRoot, 'run-progress'));
        }
      } catch {
        // tolerates: malformed host policy does not suppress checking the remaining host roots.
      }
    }
  }
  if (process.platform === 'linux') {
    roots.add('/var/lib/stitchdevkit/apps/run-progress');
    const configDir = '/etc/stitchdevkit';
    const envelopeText = await readOptionalHostConfig(
      path.join(configDir, 'run-envelope.json'),
    );
    if (envelopeText !== null) {
      try {
        const parsed = MinimalNodeEnvelopeSchema.safeParse(JSON.parse(envelopeText));
        if (parsed.success && parsed.data.policy.admissionRoot) {
          roots.add(path.resolve(parsed.data.policy.admissionRoot, 'run-progress'));
        }
      } catch {
        // tolerates: malformed host envelope does not suppress checking other host roots.
      }
    }
    const profileText = await readOptionalHostConfig(
      path.join(configDir, 'apps-profile.json'),
    );
    if (profileText !== null) {
      try {
        const parsed = MinimalNodeProfileSchema.safeParse(JSON.parse(profileText));
        if (parsed.success) {
          roots.add(path.resolve(parsed.data.stateRoot, 'run-progress'));
        }
      } catch {
        // tolerates: malformed host profile does not suppress checking other host roots.
      }
    }
  } else if (process.platform === 'darwin') {
    const uid = process.geteuid?.();
    if (uid !== undefined) {
      // tolerates: account lookup may fail in restricted environments; remaining host roots still apply.
      const account = await osAccountOf(uid).catch(() => null);
      if (account !== null) {
        const appRoot = path.join(
          account.home,
          'Library/Application Support/StitchDevKit/apps',
        );
        roots.add(path.resolve(appRoot, 'state', 'run-progress'));
        const queuePolicyText = await readOptionalHostConfig(
          path.join(appRoot, 'run-queue-policy.json'),
        );
        if (queuePolicyText !== null) {
          try {
            const parsed = MinimalNodeQueuePolicySchema.safeParse(
              JSON.parse(queuePolicyText),
            );
            if (parsed.success && parsed.data.stateRoot) {
              roots.add(path.resolve(parsed.data.stateRoot, 'run-progress'));
            }
          } catch {
            // tolerates: malformed host queue policy does not suppress checking other host roots.
          }
        }
      }
    }
  }
  return roots;
}

/** Whether `candidateRoot` points at the host's real run-progress directory rather than an isolated fixture root. */
export async function isHostRunProgressRoot(candidateRoot: string): Promise<boolean> {
  const resolved = path.resolve(candidateRoot);
  const hosts = await hostRunProgressRoots();
  return hosts.has(resolved);
}

/**
 * Whether this call or the enclosing test process forbids touching real host node roots.
 * A synthetic `environment: {}` passed inside a test worker never clears the process-level guard.
 */
export function refusesRealNodeRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): boolean {
  return (
    environment[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1' ||
    Bun.env[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1'
  );
}

/**
 * Resolve where a standalone executor writes progress when no parent run handed it a context.
 * Returns `null` when a test run opted out of touching the host's real node state (`off` or
 * `DEVKIT_REFUSE_REAL_NODE_ROOT=1` pointing at host state).
 */
export async function resolveStandaloneProgressContext(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<RunProgressEnvironment | null> {
  if (environment[RUN_PROGRESS_ENVIRONMENT] === RUN_PROGRESS_DISABLED) {
    return null;
  }
  const refuseRealHost = refusesRealNodeRoot(environment);
  const inherited = parseRunProgressEnvironment(environment[RUN_PROGRESS_ENVIRONMENT]);
  if (inherited !== null) {
    if (refuseRealHost && (await isHostRunProgressRoot(inherited.root))) {
      return null;
    }
    return inherited;
  }
  const targetRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined
      ? path.resolve(environment[NODE_ROOT_ENVIRONMENT])
      : '/';
  if (refuseRealHost && targetRoot === '/') {
    return null;
  }
  if (process.platform === 'linux') {
    const configDir = path.join(targetRoot, 'etc', 'stitchdevkit');
    const envelopeText = await readTextOrNull(path.join(configDir, 'run-envelope.json'));
    if (envelopeText !== null) {
      const parsedEnvelope = MinimalNodeEnvelopeSchema.safeParse(
        JSON.parse(envelopeText),
      );
      if (parsedEnvelope.success) {
        let stateRoot = parsedEnvelope.data.policy.admissionRoot;
        if (stateRoot === undefined) {
          const profileText = await readTextOrNull(
            path.join(configDir, 'apps-profile.json'),
          );
          if (profileText !== null) {
            const parsedProfile = MinimalNodeProfileSchema.safeParse(
              JSON.parse(profileText),
            );
            if (parsedProfile.success) stateRoot = parsedProfile.data.stateRoot;
          }
        }
        if (stateRoot !== undefined) {
          const progressRoot = path.join(stateRoot, 'run-progress');
          if (refuseRealHost && (await isHostRunProgressRoot(progressRoot))) {
            return null;
          }
          return {
            root: progressRoot,
            runId: null,
            parentId: null,
            admissionId: null,
            namedRunId: null,
            label: null,
            project: null,
            scope: null,
            visibility: 'group',
          };
        }
      }
    }
  }
  const accountRoot = await accountRunProgressRoot(environment);
  if (refuseRealHost && (await isHostRunProgressRoot(accountRoot))) {
    return null;
  }
  return {
    root: accountRoot,
    runId: null,
    parentId: null,
    admissionId: null,
    namedRunId: null,
    label: null,
    project: null,
    scope: null,
    visibility: 'private',
  };
}

export function runProgressFilePath(root: string, id: string): string {
  return path.join(root, `${UUID_SCHEMA.parse(id)}.json`);
}

export function runProgressHistoryDirectory(root: string): string {
  return path.join(root, HISTORY_DIRECTORY);
}

export function runProgressHistoryFilePath(
  root: string,
  project: string,
  planDigest: string,
): string {
  return path.join(
    runProgressHistoryDirectory(root),
    `${computeRunHistoryKey(project, planDigest)}.json`,
  );
}

export async function writeRunProgressFile(
  root: string,
  record: RunProgressFile,
  visibility: RunProgressVisibility,
): Promise<void> {
  const validated = RunProgressFileSchema.parse(record);
  const modes = runProgressModes(visibility);
  await mkdirExactMode(root, { mode: modes.directory, recursive: true });
  await writeFileAtomic(
    runProgressFilePath(root, validated.progress.id),
    `${JSON.stringify(validated, null, 2)}\n`,
    { mode: modes.file, durability: 'none' },
  );
}

export async function readRunProgressHistory(
  root: string,
  project: string,
  planDigest: string,
): Promise<RunProgressHistoryFile | null> {
  const file = runProgressHistoryFilePath(root, project, planDigest);
  const bytes = await orNullWhenAbsent(() =>
    readBoundedRegularBytes(file, MAX_PROGRESS_FILE_BYTES, { sharedInode: true }),
  );
  if (bytes === null) return null;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = RunProgressHistoryFileSchema.parse(JSON.parse(text));
  if (parsed.project !== project || parsed.planDigest !== planDigest) {
    throw new Error(`run-progress history key mismatch in ${file}`);
  }
  return parsed;
}

export async function readAllRunProgressHistory(
  root: string,
): Promise<RunProgressHistoryFile[]> {
  const historyDir = runProgressHistoryDirectory(root);
  let names: string[];
  try {
    names = (await orNullWhenAbsent(() => readdir(historyDir))) ?? [];
  } catch {
    // tolerates: optional run-progress history directory may be absent or unreadable; callers treat history as unavailable.
    return [];
  }
  const entries: RunProgressHistoryFile[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(historyDir, name);
    try {
      const bytes = await orNullWhenAbsent(() =>
        readBoundedRegularBytes(file, MAX_PROGRESS_FILE_BYTES, { sharedInode: true }),
      );
      if (bytes === null) continue;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const parsed = RunProgressHistoryFileSchema.safeParse(JSON.parse(text));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // tolerates: corrupt or unreadable run-progress history file is skipped; callers treat missing ETA as unknown.
    }
  }
  return entries;
}

export async function writeRunProgressHistory(
  root: string,
  record: RunProgressHistoryFile,
  visibility: RunProgressVisibility,
): Promise<void> {
  const validated = RunProgressHistoryFileSchema.parse(record);
  const modes = runProgressModes(visibility);
  const file = runProgressHistoryFilePath(root, validated.project, validated.planDigest);
  await mkdirExactMode(path.dirname(file), { mode: modes.directory, recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: modes.file,
    durability: 'none',
  });
}

function processKey(pid: number, instance: ProcessInstance): string {
  return JSON.stringify([
    pid,
    instance.platform,
    instance.bootId,
    instance.namespace,
    instance.startId,
  ]);
}

async function probeOwnerStatus(
  probe: typeof probeProcessOwner,
  pid: number,
  instance: ProcessInstance,
): Promise<'live' | 'gone' | 'unknown'> {
  const answer = await probe(pid, instance).catch((cause: unknown) => {
    throw new RunProgressReadError(
      'process-unavailable',
      `cannot verify process ${pid}`,
      cause,
    );
  });
  if (answer.liveness === 'gone') return 'gone';
  return answer.liveness === 'alive' && answer.identity === 'matched'
    ? 'live'
    : 'unknown';
}

function recordTerminalMs(progress: NodeRunProgress): number {
  return Date.parse(progress.finishedAt ?? progress.updatedAt);
}

async function readSingleProgressFile(
  file: string,
  expectedId: string,
): Promise<RunProgressFile | null> {
  const metadata = await lstatOrNull(file);
  if (metadata === null) return null;
  if (!metadata.isFile()) {
    throw new RunProgressReadError(
      'store-unreadable',
      `${path.basename(file)} is not a regular file`,
    );
  }
  let bytes: Buffer | null;
  try {
    /*
     * Progress files are replaced atomically via `writeFileAtomic` (`rename()`). Unlinking the
     * previous directory entry while a reader holds an open descriptor bumps the inode's `ctime`
     * without mutating a single byte, so `sharedInode: true` checks size and `mtime` only.
     */
    bytes = await orNullWhenAbsent(() =>
      readBoundedRegularBytes(file, MAX_PROGRESS_FILE_BYTES, { sharedInode: true }),
    );
  } catch (cause) {
    if (cause instanceof BoundedFileReadError) {
      throw new RunProgressReadError(
        'record-invalid',
        `${path.basename(file)}: ${cause.message}`,
        cause,
      );
    }
    throw new RunProgressReadError(
      'store-unreadable',
      `${path.basename(file)}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
  if (bytes === null) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const record = RunProgressFileSchema.parse(JSON.parse(text));
    if (record.progress.id !== expectedId) {
      throw new Error(
        `record id ${record.progress.id} does not match filename ${expectedId}.json`,
      );
    }
    return record;
  } catch (cause) {
    throw new RunProgressReadError(
      'record-invalid',
      `${path.basename(file)}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
}

/**
 * Strictly read all live and within-retention finished run progress records from `root`.
 * Missing `root` is empty; an unreadable directory, broken JSON or schema violation throws
 * `RunProgressReadError` so callers never turn corruption into an empty list.
 */
export async function readRunProgressFiles(
  root: string,
  options: {
    now?: () => Date;
    retentionMs?: number;
    probeOwner?: typeof probeProcessOwner;
  } = {},
): Promise<NodeRunProgress[]> {
  let metadata: Awaited<ReturnType<typeof lstatOrNull>>;
  try {
    metadata = await lstatOrNull(root);
  } catch (cause) {
    throw new RunProgressReadError(
      'store-unreadable',
      `cannot inspect ${root}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
  if (metadata === null) return [];
  if (!metadata.isDirectory()) {
    throw new RunProgressReadError('store-unreadable', `${root} is not a directory`);
  }
  let names: string[];
  try {
    names = await readdir(root);
  } catch (cause) {
    if (isMissing(cause)) return [];
    throw new RunProgressReadError(
      'store-unreadable',
      `cannot list ${root}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }

  const nowMs = (options.now ?? (() => new Date()))().getTime();
  const retentionMs = options.retentionMs ?? RUN_PROGRESS_RETENTION_MS;
  const probe = options.probeOwner ?? probeProcessOwner;
  const probeCache = new Map<string, Promise<'live' | 'gone' | 'unknown'>>();
  const runs: NodeRunProgress[] = [];

  for (const name of names) {
    if (name === HISTORY_DIRECTORY || name.startsWith('.')) continue;
    if (!name.endsWith('.json')) {
      throw new RunProgressReadError(
        'record-invalid',
        `unexpected progress entry: ${name}`,
      );
    }
    const id = name.slice(0, -'.json'.length);
    if (!UUID_SCHEMA.safeParse(id).success) {
      throw new RunProgressReadError(
        'record-invalid',
        `progress filename is not a UUID: ${name}`,
      );
    }
    const record = await readSingleProgressFile(path.join(root, name), id);
    if (record === null) continue;
    let progress = record.progress;
    if (progress.status === 'running') {
      const key = processKey(progress.pid, record.process);
      const pending =
        probeCache.get(key) ?? probeOwnerStatus(probe, progress.pid, record.process);
      probeCache.set(key, pending);
      const owner = await pending;
      if (owner === 'unknown') {
        throw new RunProgressReadError(
          'process-unavailable',
          `owner process ${progress.pid} for run ${progress.id} is unverifiable`,
        );
      }
      if (owner === 'gone') {
        progress = NodeRunProgressSchema.parse({
          ...progress,
          status: 'aborted',
          currentStep: null,
        });
      }
    }
    if (progress.status !== 'running') {
      const ageMs = nowMs - recordTerminalMs(progress);
      if (ageMs > retentionMs) continue;
    }
    runs.push(progress);
  }

  return runs.sort(
    (left, right) =>
      left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id),
  );
}

/**
 * Best-effort sweep of expired completed/aborted progress files run by writers when opening a
 * new run. Never removes live runs or unreadable/corrupt files (those belong to the reader).
 */
export async function sweepExpiredRunProgress(
  root: string,
  options: {
    now?: () => Date;
    retentionMs?: number;
    probeOwner?: typeof probeProcessOwner;
  } = {},
): Promise<void> {
  const metadata = await lstatOrNull(root);
  if (metadata === null || !metadata.isDirectory()) return;
  const names = await readdir(root).catch((cause: unknown) => {
    if (isMissing(cause)) return [];
    throw cause;
  });
  const nowMs = (options.now ?? (() => new Date()))().getTime();
  const retentionMs = options.retentionMs ?? RUN_PROGRESS_RETENTION_MS;
  const probe = options.probeOwner ?? probeProcessOwner;
  const retainedCompleted: Array<{ file: string; finishedMs: number }> = [];

  for (const name of names) {
    if (name === HISTORY_DIRECTORY || name.startsWith('.') || !name.endsWith('.json'))
      continue;
    const id = name.slice(0, -'.json'.length);
    if (!UUID_SCHEMA.safeParse(id).success) continue;
    const file = path.join(root, name);
    // tolerates: corrupt or unreadable progress files stay on disk so the reader surfaces them as unavailable rather than sweeping them away.
    const record = await readSingleProgressFile(file, id).catch(() => null);
    if (record === null) continue;
    if (record.progress.status === 'running') {
      if (nowMs - Date.parse(record.progress.updatedAt) <= retentionMs) continue;
      // tolerates: an unverifiable process keeps its record until the probe answers gone.
      const owner: 'live' | 'gone' | 'unknown' = await probeOwnerStatus(
        probe,
        record.progress.pid,
        record.process,
      ).catch((): 'unknown' => 'unknown');
      if (owner === 'gone') await orNullWhenAbsent(() => unlink(file));
      continue;
    }
    const finishedMs = recordTerminalMs(record.progress);
    if (nowMs - finishedMs > retentionMs) {
      await orNullWhenAbsent(() => unlink(file));
    } else {
      retainedCompleted.push({ file, finishedMs });
    }
  }

  if (retainedCompleted.length > MAX_RETAINED_COMPLETED) {
    retainedCompleted.sort((left, right) => left.finishedMs - right.finishedMs);
    const excess = retainedCompleted.slice(
      0,
      retainedCompleted.length - MAX_RETAINED_COMPLETED,
    );
    for (const entry of excess) {
      await orNullWhenAbsent(() => unlink(entry.file));
    }
  }
}
