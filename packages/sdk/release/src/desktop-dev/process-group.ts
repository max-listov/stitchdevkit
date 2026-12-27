import { realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { z } from 'zod';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { orNullWhenAbsentSync, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import type { OwnerCommandMatcher } from './contract.ts';
import { DesktopDevError } from './errors.ts';
import { processGone } from './leader.ts';

/** Default drain budget after `SIGTERM` to a dev process group; manager `kill_timeout` should exceed this. */
export const DEV_GROUP_DRAIN_MS = 22_000;

const COMMAND_TIMEOUT_MS = 10_000;
const COMMAND_MAX_BYTES = 4 * 1024 * 1024;

export const GroupRecordSchema = z.strictObject({
  owner: z.number().int().positive(),
  pid: z.number().int().positive(),
});
export type GroupRecord = z.infer<typeof GroupRecordSchema>;

export function parseGroupRecord(text: string): GroupRecord {
  const parsed = GroupRecordSchema.safeParse(parseJsonOrNull(text));
  if (!parsed.success) {
    throw new DesktopDevError(
      'DEV_GROUP_RECORD_INVALID',
      `Invalid process-group record: ${z.prettifyError(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}

export function matchesOwnerCommand(
  command: string,
  matcher: OwnerCommandMatcher,
): boolean {
  const trimmed = command.trim();
  if (trimmed === '') return false;
  return matcher instanceof RegExp ? matcher.test(trimmed) : matcher(trimmed);
}

/** Parse `ps -axo pid=,pgid=,stat=` output for non-zombie PIDs belonging to `pgid`. */
export function parseNonZombieGroupMembers(psOutput: string, pgid: number): number[] {
  const members: number[] = [];
  for (const line of psOutput.split('\n')) {
    const parts = line.trim().split(/\s+/u);
    const pid = Number(parts[0]);
    const group = Number(parts[1]);
    const state = parts[2] ?? '';
    if (group === pgid && Number.isInteger(pid) && pid > 0 && !state.startsWith('Z')) {
      members.push(pid);
    }
  }
  return members;
}

export async function listNonZombieGroupMembers(
  pgid: number,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<number[]> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-axo', 'pid=,pgid=,stat='],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: COMMAND_MAX_BYTES } },
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) {
    const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
    throw new Error(`ps exited ${outcome.exitCode ?? outcome.signal}: ${stderr}`);
  }
  return parseNonZombieGroupMembers(
    commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
    pgid,
  );
}

async function queryCommandOf(
  pid: number,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-ww', '-p', String(pid), '-o', 'command='],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) return '';
  return commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
}

/**
 * Parse batched `lsof -a -p <pids> -d cwd -Fpfn` output into a `pid -> cwd` map.
 * Only `n<path>` records immediately following an `fcwd` descriptor line are recorded so other
 * file descriptors (`ftxt`, `fmem`, `f0`, ...) never masquerade as a process working directory.
 */
export function parseLsofCwdByPid(stdout: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let currentPid: number | null = null;
  let expectCwd = false;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    const tag = line[0];
    const rest = line.slice(1);
    if (tag === 'p') {
      const pid = Number(rest);
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : null;
      expectCwd = false;
    } else if (tag === 'f') {
      expectCwd = rest === 'cwd';
    } else if (tag === 'n' && expectCwd && currentPid !== null && rest.length > 0) {
      cwds.set(currentPid, rest);
      expectCwd = false;
    }
  }
  return cwds;
}

async function queryCwdsOf(
  pids: readonly number[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Map<number, string>> {
  if (pids.length === 0) return new Map();
  const outcome = await runFiniteCommand({
    argv: ['lsof', '-a', '-p', pids.join(','), '-d', 'cwd', '-Fpfn'],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: COMMAND_MAX_BYTES } },
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  // On macOS/Linux, `lsof -a -p alive,exited` exits 1 while still printing valid `cwd` lines for
  // every living PID; parse stdout regardless of exit code and verify missing PIDs via `isGone`.
  return parseLsofCwdByPid(
    commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  );
}

/**
 * Whether process group `pgid` has zero non-zombie members in the process table.
 * Portable across Linux and macOS without relying on `kill(-pgid, 0)` `EPERM` quirks.
 */
export async function groupGone(
  pgid: number,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly listMembers?: (group: number) => Promise<readonly number[]>;
  } = {},
): Promise<boolean> {
  const members = options.listMembers
    ? await options.listMembers(pgid)
    : await listNonZombieGroupMembers(pgid, options.env);
  return members.length === 0;
}

/** How long a group that is given up at once has to leave by itself. */
const GROUP_END_GRACE_MS = 2_000;
const GROUP_END_POLL_MS = 25;

/**
 * End a group this process started itself, and answer whether it is gone. One `SIGTERM` is not enough: a
 * child that is still between its fork and its program may take it with a handler that is not its own and
 * live on, a group nobody has a record of.
 */
export async function endProcessGroup(
  pgid: number,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly graceMs?: number;
  } = {},
): Promise<boolean> {
  const graceMs = options.graceMs ?? GROUP_END_GRACE_MS;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(-pgid, signal);
    } catch {
      // tolerates: a group that is gone, or not there yet; the look below says which.
    }
    const deadline = Date.now() + graceMs;
    for (;;) {
      if (await groupGone(pgid, options)) return true;
      if (Date.now() >= deadline) break;
      await sleepAbortable(GROUP_END_POLL_MS);
    }
  }
  return false;
}

export interface ProcessGroupPorts {
  readonly ownerExists?: (pid: number) => boolean;
  readonly commandOf?: (pid: number) => Promise<string>;
  readonly groupMembers?: (pgid: number) => Promise<readonly number[]>;
  readonly cwdOf?: (pid: number) => Promise<string | null>;
  readonly cwdsOf?: (pids: readonly number[]) => Promise<ReadonlyMap<number, string>>;
  readonly isGone?: (pid: number) => Promise<boolean>;
  readonly signalGroup?: (pgid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface RetireDesktopDevGroupOptions {
  readonly ownerCommandMatcher: OwnerCommandMatcher;
  readonly currentOwner?: number;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ports?: ProcessGroupPorts;
}

async function sendGroupSignal(
  pgid: number,
  signal: 'SIGTERM' | 'SIGKILL',
  signalGroup: (pgid: number, signal: 'SIGTERM' | 'SIGKILL') => void,
  groupMembers: (pgid: number) => Promise<readonly number[]>,
): Promise<void> {
  try {
    signalGroup(pgid, signal);
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code === 'ESRCH') {
      // Group vanished between listing and signal.
      return;
    }
    if (code === 'EPERM' && (await groupGone(pgid, { listMembers: groupMembers }))) {
      // macOS can return EPERM for a group holding only unreaped zombies.
      return;
    }
    throw error;
  }
}

function canonicalizePath(target: string): string {
  return orNullWhenAbsentSync(() => realpathSync(target)) ?? path.resolve(target);
}

/**
 * Retire a previously recorded desktop-dev process group before starting a new owner or while the
 * current owner exits. Refuses if a live owner still matches `ownerCommandMatcher` or if any live
 * group member cannot be proven to run inside `repositoryRoot`. Zombies or exited members are
 * skipped; foreign-UID live processes (`EPERM` -> `isGone === false`) fail closed with
 * `DEV_GROUP_OWNERSHIP_UNPROVEN`.
 */
export async function retireDesktopDevGroup(
  recordFile: string,
  repositoryRoot: string,
  options: RetireDesktopDevGroupOptions,
): Promise<void> {
  const text = await readTextOrNull(recordFile);
  if (text === null) return;
  const stored = parseGroupRecord(text);
  const ports = options.ports ?? {};
  const ownerExists = ports.ownerExists ?? isProcessRunning;
  const commandOf = ports.commandOf ?? ((pid) => queryCommandOf(pid, options.env));
  const groupMembers =
    ports.groupMembers ?? ((pgid) => listNonZombieGroupMembers(pgid, options.env));
  const cwdsOf: (pids: readonly number[]) => Promise<ReadonlyMap<number, string>> =
    ports.cwdsOf !== undefined
      ? ports.cwdsOf
      : ports.cwdOf !== undefined
        ? async (pids) => {
            const resolved = new Map<number, string>();
            for (const pid of pids) {
              const cwd = await ports.cwdOf?.(pid);
              if (cwd) resolved.set(pid, cwd);
            }
            return resolved;
          }
        : (pids) => queryCwdsOf(pids, options.env);
  const isGone = ports.isGone ?? ((pid) => processGone(pid, { env: options.env }));
  const signalGroup =
    ports.signalGroup ??
    ((pgid, signal) => {
      process.kill(-pgid, signal);
    });
  const now = ports.now ?? (() => Date.now());
  const sleep = ports.sleep ?? ((ms) => sleepAbortable(ms));

  const isCurrent = options.currentOwner === stored.owner && stored.owner === process.pid;
  if (!isCurrent && ownerExists(stored.owner)) {
    const command = await commandOf(stored.owner);
    if (matchesOwnerCommand(command, options.ownerCommandMatcher)) {
      throw new DesktopDevError(
        'DEV_OWNER_ALREADY_RUNNING',
        `Desktop-dev owner pid ${stored.owner} is still running (${command})`,
      );
    }
  }

  const canonicalRepo = canonicalizePath(repositoryRoot);
  const members = await groupMembers(stored.pid);
  const cwds = members.length > 0 ? await cwdsOf(members) : new Map<number, string>();
  let provenMembers = 0;
  for (const pid of members) {
    const cwd = cwds.get(pid) ?? null;
    if (!cwd) {
      if (await isGone(pid)) continue;
      throw new DesktopDevError(
        'DEV_GROUP_OWNERSHIP_UNPROVEN',
        `Cannot prove ownership of live process ${pid} in group ${stored.pid}: cwd unreadable`,
      );
    }
    const canonicalCwd = canonicalizePath(cwd);
    if (
      canonicalCwd !== canonicalRepo &&
      !canonicalCwd.startsWith(`${canonicalRepo}${path.sep}`)
    ) {
      throw new DesktopDevError(
        'DEV_GROUP_OWNERSHIP_UNPROVEN',
        `Process ${pid} in group ${stored.pid} runs outside ${canonicalRepo} (${canonicalCwd})`,
      );
    }
    provenMembers += 1;
  }

  if (provenMembers > 0) {
    const timeoutMs = options.timeoutMs ?? DEV_GROUP_DRAIN_MS;
    const pollMs = options.pollMs ?? 100;
    await sendGroupSignal(stored.pid, 'SIGTERM', signalGroup, groupMembers);
    const termDeadline = now() + timeoutMs;
    while (
      now() < termDeadline &&
      !(await groupGone(stored.pid, { listMembers: groupMembers }))
    ) {
      await sleep(pollMs);
    }
    if (!(await groupGone(stored.pid, { listMembers: groupMembers }))) {
      await sendGroupSignal(stored.pid, 'SIGKILL', signalGroup, groupMembers);
      const killDeadline = now() + Math.min(2_000, timeoutMs);
      while (
        now() < killDeadline &&
        !(await groupGone(stored.pid, { listMembers: groupMembers }))
      ) {
        await sleep(pollMs);
      }
      if (!(await groupGone(stored.pid, { listMembers: groupMembers }))) {
        throw new DesktopDevError(
          'DEV_GROUP_DRAIN_TIMEOUT',
          `Process group ${stored.pid} did not drain within ${timeoutMs} ms`,
        );
      }
    }
  }

  await rm(recordFile, { force: true });
}
