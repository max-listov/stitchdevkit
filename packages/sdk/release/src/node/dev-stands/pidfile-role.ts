import { rm } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import {
  observeProcessInstance,
  type ProcessInstance,
  ProcessInstanceSchema,
  probeProcessOwner,
} from 'stitchkit/process';
import { z } from 'zod';
import { ambientEnvironmentWithoutInspector } from '../../../../src/command.ts';
import {
  parseJsonOrNull,
  readTextOrNull,
  runFiniteCommand,
} from '../../../../src/index.ts';
import type { DevStandRoleDeclaration, DevStandRoleObservation } from './contract.ts';
import { DevStandError } from './errors.ts';
import {
  findLivingIsolatedMembers,
  type IsolatedProcessGroup,
  isPidAlive,
  type PidfileControlDeps,
  readIsolatedProcessGroup,
} from './process-isolation.ts';

type PidfileRole = Extract<DevStandRoleDeclaration, { kind: 'pidfile' }>;

const PidfileInstanceRecordSchema = z.strictObject({
  pid: z.number().int().positive(),
  instance: ProcessInstanceSchema,
});

function pidInstanceFile(pidFile: string): string {
  return `${pidFile}.instance.json`;
}

function defaultSignalProcess(target: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

async function readRecordedPidInstance(
  pidFile: string,
  pid: number,
): Promise<
  | { state: 'absent' }
  | { state: 'stale' }
  | { state: 'corrupt' }
  | { state: 'present'; instance: ProcessInstance }
> {
  let raw: string | null;
  try {
    raw = await readTextOrNull(pidInstanceFile(pidFile));
  } catch {
    return { state: 'corrupt' };
  }
  if (raw === null || raw.trim() === '') return { state: 'absent' };
  const parsed = PidfileInstanceRecordSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) return { state: 'corrupt' };
  if (parsed.data.pid !== pid) return { state: 'stale' };
  return { state: 'present', instance: parsed.data.instance };
}

async function removePidArtifacts(pidFile: string): Promise<void> {
  await rm(pidFile, { force: true });
  await rm(pidInstanceFile(pidFile), { force: true });
}

function pidfileObservation(
  id: string,
  status: DevStandRoleObservation['status'],
  pid: number | null,
): DevStandRoleObservation {
  return { id, kind: 'pidfile', status, pid, unit: null, processName: null };
}

async function parsePidFile(
  pidFile: string,
): Promise<{ state: 'absent' } | { state: 'invalid' } | { state: 'valid'; pid: number }> {
  let raw: string | null;
  try {
    raw = await readTextOrNull(pidFile);
  } catch {
    return { state: 'invalid' };
  }
  if (raw === null || raw.trim() === '') return { state: 'absent' };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { state: 'invalid' };
  const pid = Number(trimmed);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: 'invalid' };
  return { state: 'valid', pid };
}

/**
 * Observes a pidfile-backed role from its declared PID file and kernel process identity.
 *
 * A PID file names a number, not a process: the number outlives the process that wrote it and is
 * given to another. The role is `running` only while the process holding that number is the one
 * recorded when DevKit started the role (`<pidFile>.instance.json`). A living process with no such
 * record, or with a record for another number, is `unknown`: it may be the role started by hand, and
 * it may be a stranger, and nothing here can tell.
 */
export async function observePidfileRole(
  role: PidfileRole,
  deps: PidfileControlDeps = {},
): Promise<DevStandRoleObservation> {
  const parsed = await parsePidFile(role.pidFile);
  if (parsed.state === 'absent') return pidfileObservation(role.id, 'stopped', null);
  if (parsed.state === 'invalid') return pidfileObservation(role.id, 'unknown', null);
  const { pid } = parsed;
  const probeOwner = deps.probeOwner ?? probeProcessOwner;
  const recorded = deps.expectedInstance
    ? { state: 'present', instance: deps.expectedInstance }
    : await readRecordedPidInstance(role.pidFile, pid);
  if (recorded.state === 'corrupt') return pidfileObservation(role.id, 'unknown', null);
  if (recorded.state === 'present' && 'instance' in recorded && recorded.instance) {
    const ownership = await probeOwner(pid, recorded.instance);
    if (
      ownership.identity === 'pid-gone' ||
      ownership.identity === 'different-boot' ||
      ownership.liveness === 'gone'
    ) {
      return pidfileObservation(role.id, 'stopped', null);
    }
    if (ownership.identity === 'reused-pid' || ownership.identity !== 'matched') {
      return pidfileObservation(role.id, 'unknown', null);
    }
    const alive = await isPidAlive(pid, deps);
    return pidfileObservation(role.id, alive ? 'running' : 'stopped', alive ? pid : null);
  }
  return pidfileObservation(
    role.id,
    (await isPidAlive(pid, deps)) ? 'unknown' : 'stopped',
    null,
  );
}

async function resolveExpectedInstanceForStop(
  role: PidfileRole,
  pid: number,
  deps: PidfileControlDeps,
): Promise<{ status: 'stopped' } | { status: 'running'; instance: ProcessInstance }> {
  const probeOwner = deps.probeOwner ?? probeProcessOwner;
  const recorded = deps.expectedInstance
    ? { state: 'present', instance: deps.expectedInstance }
    : await readRecordedPidInstance(role.pidFile, pid);
  if (recorded.state === 'corrupt') {
    throw new DevStandError(
      'role-stop-failed',
      `pidfile role "${role.id}" has corrupt process instance record`,
    );
  }
  if (recorded.state === 'present' && 'instance' in recorded && recorded.instance) {
    const check = await probeOwner(pid, recorded.instance);
    if (check.identity === 'reused-pid') {
      throw new DevStandError(
        'role-stop-failed',
        `pid ${pid} for role "${role.id}" was reused by another process (ProcessInstance changed)`,
      );
    }
    if (
      check.identity === 'pid-gone' ||
      check.identity === 'different-boot' ||
      check.liveness === 'gone'
    ) {
      return { status: 'stopped' };
    }
    if (check.identity !== 'matched') {
      if (!(await isPidAlive(pid, deps))) return { status: 'stopped' };
      throw new DevStandError(
        'role-stop-failed',
        `cannot verify ProcessInstance for pid ${pid} of role "${role.id}"`,
      );
    }
    if (!(await isPidAlive(pid, deps))) return { status: 'stopped' };
    return { status: 'running', instance: recorded.instance };
  }
  if (!(await isPidAlive(pid, deps))) return { status: 'stopped' };
  /* The process holding the number today is not evidence of who wrote the number down. */
  throw new DevStandError(
    'role-stop-failed',
    `pid ${pid} of role "${role.id}" has no process instance recorded at its start (${recorded.state}): the role was not started here, and a process is never signalled on its number alone`,
  );
}

async function verifyInstanceBeforeSignal(
  role: PidfileRole,
  pid: number,
  expectedInstance: ProcessInstance,
  deps: PidfileControlDeps,
): Promise<'matched' | 'gone'> {
  const probeOwner = deps.probeOwner ?? probeProcessOwner;
  const check = await probeOwner(pid, expectedInstance);
  if (check.identity === 'reused-pid' || check.identity === 'different-boot') {
    throw new DevStandError(
      'role-stop-failed',
      `pid ${pid} for role "${role.id}" changed ProcessInstance before signal (PID reuse detected)`,
    );
  }
  if (check.identity === 'pid-gone' || check.liveness === 'gone') return 'gone';
  if (check.identity !== 'matched') {
    throw new DevStandError(
      'role-stop-failed',
      `cannot confirm ProcessInstance for pid ${pid} of role "${role.id}" before signal`,
    );
  }
  return 'matched';
}

async function waitUntilPidfileQuiescent(input: {
  pid: number;
  expectedInstance: ProcessInstance;
  isolatedGroup: IsolatedProcessGroup | null;
  timeoutMs: number;
  deps: PidfileControlDeps;
}): Promise<'quiescent' | 'timeout' | 'reused'> {
  const probeOwner = input.deps.probeOwner ?? probeProcessOwner;
  const sleep = input.deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const check = await probeOwner(input.pid, input.expectedInstance);
    if (check.identity === 'reused-pid') return 'reused';
    const leaderAlive =
      check.identity === 'matched' &&
      check.liveness === 'alive' &&
      (await isPidAlive(input.pid, input.deps));
    const unknownAlive =
      check.identity === 'unavailable' && (await isPidAlive(input.pid, input.deps));
    if (!leaderAlive && !unknownAlive) {
      if (!input.isolatedGroup) return 'quiescent';
      const living = await findLivingIsolatedMembers(input.isolatedGroup, input.deps);
      if (!living.some((member) => member.pid !== input.pid)) return 'quiescent';
    }
    if (Date.now() >= deadline) return 'timeout';
    await sleep(50);
  }
}

/**
 * Stops a pidfile role safely: verifies kernel `ProcessInstance` against PID reuse,
 * signals `-pgid` ONLY when the process group is proven isolated (`rawPgid === pid` and
 * zero foreign members), escalates to SIGKILL only on the verified identity, and confirms quiescence.
 */
export async function stopPidfileRole(
  role: PidfileRole,
  deps: PidfileControlDeps = {},
): Promise<void> {
  const parsed = await parsePidFile(role.pidFile);
  if (parsed.state === 'absent') {
    await removePidArtifacts(role.pidFile);
    return;
  }
  if (parsed.state === 'invalid') {
    throw new DevStandError(
      'role-stop-failed',
      `cannot observe pidfile role "${role.id}" at ${role.pidFile}`,
    );
  }
  const { pid } = parsed;
  const ownPid = deps.ownPid ?? process.pid;
  if (pid === ownPid || pid === 1) {
    throw new DevStandError(
      'role-stop-failed',
      `refusing to signal protected pid ${pid} for role "${role.id}"`,
    );
  }
  const resolved = await resolveExpectedInstanceForStop(role, pid, deps);
  if (resolved.status === 'stopped') {
    await removePidArtifacts(role.pidFile);
    return;
  }
  const expectedInstance = resolved.instance;
  const isolatedGroup = await readIsolatedProcessGroup(pid, deps);
  const sendSignal = deps.signal ?? defaultSignalProcess;

  const preTerm = await verifyInstanceBeforeSignal(role, pid, expectedInstance, deps);
  if (preTerm === 'matched') {
    try {
      if (isolatedGroup !== null) sendSignal(-isolatedGroup.pgid, 'SIGTERM');
      sendSignal(pid, 'SIGTERM');
    } catch (cause) {
      throw new DevStandError(
        'role-stop-failed',
        `failed to send SIGTERM to role "${role.id}" (pid ${pid})`,
        { cause },
      );
    }
  }
  const termOutcome = await waitUntilPidfileQuiescent({
    pid,
    expectedInstance,
    isolatedGroup,
    timeoutMs: role.stopTimeoutMs,
    deps,
  });
  if (termOutcome === 'quiescent') {
    await removePidArtifacts(role.pidFile);
    return;
  }
  if (termOutcome === 'reused') {
    throw new DevStandError(
      'role-stop-failed',
      `pid ${pid} for role "${role.id}" changed ProcessInstance during stop (PID reuse detected)`,
    );
  }
  if (!role.forceKillOnTimeout) {
    throw new DevStandError(
      'role-quiescence-timeout',
      `role "${role.id}" (pid ${pid}) did not exit within ${role.stopTimeoutMs}ms`,
    );
  }
  const preKill = await verifyInstanceBeforeSignal(role, pid, expectedInstance, deps);
  try {
    if (preKill === 'matched') {
      const killGroup =
        isolatedGroup !== null ? await readIsolatedProcessGroup(pid, deps) : null;
      if (killGroup !== null) sendSignal(-killGroup.pgid, 'SIGKILL');
      sendSignal(pid, 'SIGKILL');
    } else if (isolatedGroup !== null) {
      const stragglers = await findLivingIsolatedMembers(isolatedGroup, deps);
      for (const member of stragglers) {
        if (member.pid !== pid) sendSignal(member.pid, 'SIGKILL');
      }
    }
  } catch (cause) {
    throw new DevStandError(
      'role-stop-failed',
      `failed to send SIGKILL to role "${role.id}" (pid ${pid})`,
      { cause },
    );
  }
  const killOutcome = await waitUntilPidfileQuiescent({
    pid,
    expectedInstance,
    isolatedGroup,
    timeoutMs: 2_000,
    deps,
  });
  if (killOutcome === 'reused') {
    throw new DevStandError(
      'role-stop-failed',
      `pid ${pid} for role "${role.id}" changed ProcessInstance after SIGKILL (PID reuse detected)`,
    );
  }
  if (killOutcome !== 'quiescent') {
    throw new DevStandError(
      'role-quiescence-timeout',
      `role "${role.id}" (pid ${pid}) remained active after SIGKILL`,
    );
  }
  await removePidArtifacts(role.pidFile);
}

/** Launches a pidfile role via its declared starter command, confirms a live PID, and records its ProcessInstance. */
export async function startPidfileRole(
  role: PidfileRole,
  projectRoot: string,
  deps: PidfileControlDeps = {},
): Promise<void> {
  const [executable, ...args] = role.startArgv;
  if (!executable) {
    throw new DevStandError(
      'role-start-failed',
      `pidfile role "${role.id}" has empty startArgv`,
    );
  }
  const before = await observePidfileRole(role, deps);
  if (before.status === 'running') return;
  if (before.status !== 'stopped') {
    throw new DevStandError(
      'role-start-failed',
      `pidfile role "${role.id}" cannot be told from a stranger at ${role.pidFile}: a second copy is not started beside a process nobody recorded`,
    );
  }
  /* Stopped: whatever PID file is read from here on was written by this start. */
  await removePidArtifacts(role.pidFile);
  const result = await runFiniteCommand({
    argv: [executable, ...args],
    cwd: role.cwd ?? projectRoot,
    environment: ambientEnvironmentWithoutInspector(role.env ?? {}),
    descendants: {
      leave: 'dev stand pidfile role daemon outlives its starter command until stopped',
    },
    output: { capture: { maxBytes: 65_536 } },
    timeoutMs: role.startTimeoutMs,
    drainTimeoutMs: 2_000,
  });
  if (result.exitCode !== 0) {
    throw new DevStandError(
      'role-start-failed',
      `role "${role.id}" start command exited ${result.exitCode ?? 'signal'}`,
    );
  }
  const observeInstance = deps.observeInstance ?? observeProcessInstance;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = Date.now() + role.startTimeoutMs;
  for (;;) {
    const parsed = await parsePidFile(role.pidFile);
    if (parsed.state === 'valid' && (await isPidAlive(parsed.pid, deps))) {
      const observed = await observeInstance(parsed.pid);
      if (observed.state === 'observed') {
        const record = PidfileInstanceRecordSchema.parse({
          pid: parsed.pid,
          instance: observed.instance,
        });
        await writeFileAtomic(
          pidInstanceFile(role.pidFile),
          `${JSON.stringify(record)}\n`,
          { mode: 0o640, durability: 'directory' },
        );
        return;
      }
    }
    if (Date.now() >= deadline) {
      throw new DevStandError(
        'role-start-failed',
        `role "${role.id}" did not report a running PID at ${role.pidFile}`,
      );
    }
    await sleep(50);
  }
}
