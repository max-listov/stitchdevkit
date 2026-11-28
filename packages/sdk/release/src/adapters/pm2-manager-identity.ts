import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  observeProcessInstance,
  ProcessInstanceSchema,
  probeProcessOwner,
} from 'stitchkit/process';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalJson } from '../../../src/index.ts';
import { pm2Home } from '../supervisor/pm2-home.ts';

export const Pm2ManagerIdentitySchema = z.strictObject({
  managerScope: AbsolutePathSchema,
  osUid: z.number().int().nonnegative(),
  daemonPid: z.number().int().positive(),
  daemonInstance: ProcessInstanceSchema,
  logFile: AbsolutePathSchema,
});
type Pm2ManagerIdentity = z.infer<typeof Pm2ManagerIdentitySchema>;

export async function maintenanceInstance(pid: number) {
  const observation = await observeProcessInstance(pid);
  if (observation.state !== 'observed')
    throw new Error('pm2-maintenance-native-instance-unavailable', {
      cause: observation.cause,
    });
  const owner = await probeProcessOwner(pid, observation.instance);
  if (owner.identity !== 'matched' || owner.liveness !== 'alive')
    throw new Error('pm2-maintenance-native-instance-unavailable', {
      cause: owner.cause,
    });
  return observation.instance;
}

/** Observation identity is independent of any special stock-PM2 mutation support. */
export async function readPm2ManagerIdentity(): Promise<Pm2ManagerIdentity> {
  if (process.platform !== 'linux')
    throw new Error('pm2-maintenance-platform-unsupported');
  const managerScope = await realpath(pm2Home());
  const osUid = process.getuid?.();
  if (osUid === undefined) throw new Error('pm2-maintenance-uid-unavailable');
  const home = await stat(managerScope);
  const socket = await stat(path.join(managerScope, 'rpc.sock'));
  if (home.uid !== osUid || !socket.isSocket() || socket.uid !== osUid)
    throw new Error('pm2-maintenance-scope-unproven');
  const daemonPid = Number(
    (await readFile(path.join(managerScope, 'pm2.pid'), 'utf8')).trim(),
  );
  if (!Number.isSafeInteger(daemonPid) || daemonPid <= 0)
    throw new Error('pm2-maintenance-daemon-unproven');
  const daemonInstance = await maintenanceInstance(daemonPid);
  const logFile = await realpath(`/proc/${daemonPid}/fd/1`);
  const log = await stat(logFile);
  if (!log.isFile() || log.uid !== osUid)
    throw new Error('pm2-maintenance-daemon-journal-unproven');
  return Pm2ManagerIdentitySchema.parse({
    managerScope,
    osUid,
    daemonPid,
    daemonInstance,
    logFile,
  });
}

export async function assertPm2ManagerIdentity(
  expected: Pm2ManagerIdentity,
): Promise<void> {
  if (canonicalJson(await readPm2ManagerIdentity()) !== canonicalJson(expected))
    throw new Error('pm2-maintenance-scope-changed');
}
