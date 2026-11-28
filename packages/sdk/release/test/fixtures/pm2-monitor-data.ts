import { readPm2MonitorRows } from '../../src/host-apps/pm2/pm2-rpc-read.ts';
import { inspectPm2HostProcesses } from '../../src/host-apps/pm2/process.ts';

/** The processes of a PM2 listing, every row valid or the whole listing refused. */
export function parsePm2HostProcesses(raw: unknown) {
  const inspected = inspectPm2HostProcesses(raw);
  if (inspected.rejected.length > 0)
    throw new Error('PM2 process inventory contains invalid rows');
  return inspected.processes;
}

/** Bundled low-level transports read one exact owner socket; no PM2 API, CLI, bootstrap or reconnect. */
export async function readPm2MonitorData(
  input: Parameters<typeof readPm2MonitorRows>[0],
) {
  return parsePm2HostProcesses(await readPm2MonitorRows(input));
}
