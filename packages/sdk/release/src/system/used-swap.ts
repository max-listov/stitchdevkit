import { readFile } from 'node:fs/promises';
import { askSystem } from './system-command.ts';

const MIB = 1_024 * 1_024;

async function readSystemCommand(argv: readonly [string, ...string[]]): Promise<string> {
  const { exitCode, stdout } = await askSystem(argv);
  if (exitCode !== 0)
    throw new Error(`swap-measurement-unreadable: ${argv[0]} exited ${exitCode}`);
  return stdout;
}

const readSwapUsage = () => readSystemCommand(['/usr/sbin/sysctl', '-n', 'vm.swapusage']);

/** What `sysctl -n vm.swapusage` of macOS says is used, or `null` when it says none of it. */
export function usedFromSwapUsage(text: string): number | null {
  const used = /\bused = (\d+(?:\.\d+)?)M\b/.exec(text)?.[1];
  return used === undefined ? null : Math.round(Number(used) * MIB);
}

/** What `/proc/meminfo` says is used, or `null` when one of its two lines is missing. */
export function usedFromMeminfo(text: string): number | null {
  const [total, free] = ['SwapTotal', 'SwapFree'].map(
    (name) => new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(text)?.[1],
  );
  return total === undefined || free === undefined
    ? null
    : (Number(total) - Number(free)) * 1_024;
}

/** How many bytes of swap the machine uses now. A machine that does not say it is an error, never 0. */
export async function measureUsedSwap(
  input: { platform?: NodeJS.Platform; read?: () => Promise<string> } = {},
): Promise<number> {
  const isMac = (input.platform ?? process.platform) === 'darwin';
  const read =
    input.read ?? (isMac ? readSwapUsage : () => readFile('/proc/meminfo', 'utf8'));
  const used = (isMac ? usedFromSwapUsage : usedFromMeminfo)(await read());
  if (used === null)
    throw new Error('swap-measurement-unreadable: the system did not say what is used');
  return used;
}

/** The pages `vm_stat` of macOS counts as swapped out since the start, or `null` when it names none. */
export function swappedOutFromVmStat(text: string): number | null {
  const pages = /^Swapouts:\s+(\d+)\.?$/m.exec(text)?.[1];
  return pages === undefined ? null : Number(pages);
}

/** The same from `/proc/vmstat`. */
export function swappedOutFromVmstat(text: string): number | null {
  const pages = /^pswpout (\d+)$/m.exec(text)?.[1];
  return pages === undefined ? null : Number(pages);
}

/** How many pages the machine wrote to swap since it started; it only grows. */
export async function measureSwappedOut(
  input: { platform?: NodeJS.Platform; read?: () => Promise<string> } = {},
): Promise<number> {
  const isMac = (input.platform ?? process.platform) === 'darwin';
  const read =
    input.read ??
    (isMac
      ? () => readSystemCommand(['/usr/bin/vm_stat'])
      : () => readFile('/proc/vmstat', 'utf8'));
  const pages = (isMac ? swappedOutFromVmStat : swappedOutFromVmstat)(await read());
  if (pages === null)
    throw new Error('swap-measurement-unreadable: the system did not say what it wrote');
  return pages;
}
