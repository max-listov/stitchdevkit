import { spawn } from 'node:child_process';
import { open, readFile, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import {
  observeProcessInstance,
  type ProcessInstance,
  probeProcessOwner,
} from 'stitchkit/process';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../../src/exact-mode-file.ts';
import { orNullWhenAbsent, readTextOrNull } from '../../../../src/fs-presence.ts';
import { readProcess } from '../../../../src/process-descriptors.ts';
import { classifyListenerOwnership } from '../../node/local-port-ownership.ts';
import { procStatProcessGroup } from '../../system/proc-fs.ts';
import { ProjectRunProcessIdentitySchema } from './project-run-contract.ts';

export async function resolveProjectRunCommand(input: {
  executablePath: string;
  sourceDirectory: string;
  manifestFile: string;
}): Promise<[string, ...string[]]> {
  const compiledRunner = path.join(path.dirname(input.executablePath), 'project-runner');
  const [executableFile, compiledRunnerFile] = await Promise.all([
    stat(input.executablePath),
    orNullWhenAbsent(() => stat(compiledRunner)),
  ]);
  return compiledRunnerFile !== null &&
    compiledRunnerFile.dev === executableFile.dev &&
    compiledRunnerFile.ino === executableFile.ino
    ? [compiledRunner, input.manifestFile]
    : [
        input.executablePath,
        '--no-env-file',
        Bun.resolveSync('./project-runner.js', input.sourceDirectory),
        input.manifestFile,
      ];
}

export async function readLinuxProcessIdentity(pid: number) {
  /* A process that left has no identity; one the kernel will not describe is not "gone". */
  const read = await readProcess(() => readFile(`/proc/${pid}/stat`, 'utf8'));
  if (read.state === 'gone') return null;
  if (read.state === 'refused')
    throw new Error(`project-run-process-unreadable: /proc/${pid}/stat (${read.code})`);
  const record = read.value;
  const processGroup = procStatProcessGroup(record);
  const observed = await observeProcessInstance(pid);
  const birth = observed.state === 'observed' ? observed.instance.startId : null;
  if (!processGroup || !/^\d+$/.test(processGroup) || !birth) {
    return null;
  }
  return ProjectRunProcessIdentitySchema.parse({
    pid,
    processGroupId: Number(processGroup),
    birth,
    ...(observed.state === 'observed' ? { instance: observed.instance } : {}),
  });
}

export async function launchProjectRunProcess(input: {
  executable: string;
  args: string[];
  cwd: string;
  port: number | null;
  stateRoot: string;
  sessionRoot: string;
  logFile: string;
  timeoutMs?: number;
  environment?: Record<string, string | undefined>;
  inheritEnvironment?: boolean;
  maxLogBytes?: number;
}) {
  await mkdirExactMode(input.sessionRoot, { mode: 0o750, recursive: true });
  const identityFile = path.join(input.sessionRoot, 'process-identity.json');
  const manifestFile = path.join(input.sessionRoot, 'launch.json');
  await writeFileExactMode(
    manifestFile,
    `${JSON.stringify({
      executable: input.executable,
      args: input.args,
      cwd: input.cwd,
      port: input.port,
      stateRoot: input.stateRoot,
      identityFile,
      inheritEnvironment: input.inheritEnvironment ?? true,
      environmentNames: Object.keys(input.environment ?? {}).sort(),
      ...(input.maxLogBytes === undefined
        ? {}
        : { logFile: input.logFile, maxLogBytes: input.maxLogBytes }),
    })}\n`,
    { mode: 0o600 },
  );
  const log =
    input.maxLogBytes === undefined ? await open(input.logFile, 'a', 0o640) : null;
  /* A compiled surface cannot spawn a TypeScript file from Bun's embedded fs. */
  const [runnerExecutable, ...runnerArgs] = await resolveProjectRunCommand({
    executablePath: process.execPath,
    sourceDirectory: import.meta.dir,
    manifestFile,
  });
  /* A detached daemon that outlives this call and reports through an identity file; no runner owns its lifetime. */
  const child = spawn(runnerExecutable, runnerArgs, {
    detached: true,
    env:
      input.inheritEnvironment === false
        ? Object.fromEntries(
            Object.entries(input.environment ?? {}).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          )
        : undefined,
    stdio: log ? ['ignore', log.fd, log.fd] : 'ignore',
  });
  child.unref();
  await log?.close();
  const deadline = Date.now() + (input.timeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    const bytes = await readTextOrNull(identityFile);
    if (bytes !== null) return ProjectRunProcessIdentitySchema.parse(JSON.parse(bytes));
    if (child.exitCode !== null) throw new Error('project-run-launcher-exited');
    await Bun.sleep(20);
  }
  throw new Error('project-run-launcher-identity-timeout');
}

export type ProjectRunReadiness =
  | { status: 'ready'; ownership: 'ours' | 'unverified' }
  | { status: 'timeout' }
  | { status: 'foreign-listener' };

/**
 * Readiness means our process answers, not that the port does. Given the process
 * group we launched, a successful connect is followed by the question of who holds
 * the listening socket, and a listener that is not ours ends the wait with its own
 * status: our process can never bind a port someone else already holds, so waiting
 * out the deadline would only delay the same refusal.
 *
 * Without an owner the answer is `unverified`, which is the old contract and says
 * so. It is never reported as `ours`.
 */
export async function waitForProjectRunReadiness(input: {
  port: number;
  timeoutMs: number;
  owner?: { processGroupId: number };
}): Promise<ProjectRunReadiness> {
  const deadline = Date.now() + input.timeoutMs;
  while (Date.now() < deadline) {
    const answered = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port: input.port });
      const finish = (value: boolean) => {
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(100);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    });
    if (answered) {
      if (!input.owner) return { status: 'ready', ownership: 'unverified' };
      const ownership = await classifyListenerOwnership({
        port: input.port,
        processGroupId: input.owner.processGroupId,
      });
      if (ownership === 'ours') return { status: 'ready', ownership: 'ours' };
      if (ownership === 'foreign') return { status: 'foreign-listener' };
      if (ownership === 'unreadable') return { status: 'ready', ownership: 'unverified' };
      /* `absent`: the listener closed between the connect and the reading of the
       * kernel table, so nothing is decided yet and the deadline still governs. */
    }
    await Bun.sleep(50);
  }
  return { status: 'timeout' };
}

export async function stopOwnedProjectRun(input: {
  identity: {
    pid: number;
    processGroupId: number;
    birth: string;
    instance?: ProcessInstance;
  };
  timeoutMs?: number;
  forceAfterTimeout?: boolean;
}): Promise<'stopped' | 'owner-lost' | 'graceful-timeout'> {
  const ownership = await probeProcessOwner(
    input.identity.pid,
    input.identity.instance ?? null,
  );
  if (ownership.identity !== 'matched' || ownership.liveness !== 'alive')
    return 'owner-lost';
  const observed = await readLinuxProcessIdentity(input.identity.pid);
  if (
    observed === null ||
    observed.birth !== input.identity.birth ||
    observed.processGroupId !== input.identity.processGroupId
  ) {
    return 'owner-lost';
  }
  process.kill(-input.identity.processGroupId, 'SIGTERM');
  const deadline = Date.now() + (input.timeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    const current = await readLinuxProcessIdentity(input.identity.pid);
    if (current === null || current.birth !== input.identity.birth) return 'stopped';
    await Bun.sleep(50);
  }
  const current = await readLinuxProcessIdentity(input.identity.pid);
  if (
    current === null ||
    current.birth !== input.identity.birth ||
    current.processGroupId !== input.identity.processGroupId
  ) {
    return current === null ? 'stopped' : 'owner-lost';
  }
  if (input.forceAfterTimeout === false) return 'graceful-timeout';
  process.kill(-input.identity.processGroupId, 'SIGKILL');
  return 'stopped';
}
