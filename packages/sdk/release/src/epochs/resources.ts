import { runStageCommand, type StageCapture } from '../engine/command.ts';
import { pm2DaemonProbe, readPm2HostInventory } from '../host-apps/pm2/inventory.ts';
import type { Pm2HostProcess } from '../host-apps/pm2/process.ts';
import type { EpochResources } from './node-contract.ts';
import type { EpochSubject } from './subject.ts';

const PM2_COMMAND = 'pm2';

export type Pm2Read =
  | { status: 'ok'; processes: Pm2HostProcess[]; rejectedNames: (string | null)[] }
  | { status: 'unavailable'; reason: string };

/** One bounded `pm2 jlist`; the same reader the apps surface uses. */
export async function readPm2Processes(
  input: { capture?: StageCapture; pm2Command?: string } = {},
): Promise<Pm2Read> {
  const read = await readPm2HostInventory({
    capture: input.capture ?? runStageCommand,
    command: input.pm2Command ?? PM2_COMMAND,
    ...(input.capture ? {} : { daemon: pm2DaemonProbe(input.pm2Command ?? PM2_COMMAND) }),
  });
  if (read.status !== 'ok') return { status: 'unavailable', reason: read.reason };
  return {
    status: 'ok',
    processes: read.processes,
    rejectedNames: read.rejected.map((row) => row.name),
  };
}

/** Rows for the manifest's PM2 processes, matched by name: a PM2 row's own identity is synthetic. */
export function processResources(input: {
  pm2: Pm2Read;
  systemd: EpochResources;
  subject: Pick<EpochSubject, 'pm2Targets' | 'systemdTargets' | 'unreadTargets'>;
  now: Date;
}): EpochResources {
  const rows: EpochResources['rows'] = [];
  const unavailable: EpochResources['unavailable'] = [];
  for (const target of input.subject.pm2Targets) {
    if (input.pm2.status !== 'ok') {
      unavailable.push({ target: target.id, reason: `pm2-${input.pm2.reason}` });
      continue;
    }
    if (
      input.pm2.rejectedNames.some((name) => name === null || name === target.processName)
    ) {
      unavailable.push({ target: target.id, reason: 'pm2-row-invalid' });
      continue;
    }
    const child = input.pm2.processes.find((row) => row.name === target.processName);
    if (!child) {
      unavailable.push({ target: target.id, reason: 'pm2-process-missing' });
      continue;
    }
    const online = child.pm2_env.status === 'online';
    rows.push({
      target: target.id,
      processName: target.processName,
      state: child.pm2_env.status,
      pid: child.pid ?? null,
      restarts: child.pm2_env.restart_time,
      uptimeMs: online
        ? Math.max(0, input.now.getTime() - child.pm2_env.pm_uptime)
        : null,
      memoryBytes: child.monit.memory ?? null,
      cpuPercent: child.monit.cpu ?? null,
      releaseSha: child.pm2_env.DEVKIT_RELEASE_SHA ?? null,
    });
  }
  rows.push(...input.systemd.rows);
  unavailable.push(...input.systemd.unavailable);
  for (const target of input.subject.unreadTargets)
    unavailable.push({ target: target.id, reason: `${target.kind}-resources-not-read` });
  return { rows, unavailable };
}
