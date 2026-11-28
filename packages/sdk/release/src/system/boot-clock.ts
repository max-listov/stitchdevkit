import { readFile } from 'node:fs/promises';
import { uptime } from 'node:os';

/** Linux's fractional boot clock, shared by host and epoch resource readers. */
export async function readHostUptimeSeconds(): Promise<number> {
  const value =
    process.platform === 'linux'
      ? Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0])
      : uptime();
  if (!Number.isFinite(value) || value < 0) throw new Error('Host boot clock is invalid');
  return value;
}
