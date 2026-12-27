import { readFile } from 'node:fs/promises';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { commandText, runFiniteCommand } from '../../../src/command.ts';

const LINUX_BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';
const DARWIN_BOOT_TIME_TIMEOUT_MS = 5_000;
const DARWIN_BOOT_TIME_MAX_OUTPUT_BYTES = 4_096;

/** The kernel's identity for this boot of a Linux machine. */
export async function readLinuxBootId(): Promise<string> {
  return (await readFile(LINUX_BOOT_ID_FILE, 'utf8')).trim();
}

/**
 * One identity per boot of this machine, so a record written before a reboot is
 * told from one written after it. Linux names the boot itself; macOS names only
 * the boot time, which is digested so both platforms yield an opaque string.
 */
export async function readBootIdentity(platform: NodeJS.Platform): Promise<string> {
  if (platform === 'linux') return readLinuxBootId();
  const result = await runFiniteCommand({
    argv: ['/usr/sbin/sysctl', '-n', 'kern.boottime'],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: DARWIN_BOOT_TIME_MAX_OUTPUT_BYTES } },
    timeoutMs: DARWIN_BOOT_TIME_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) throw new Error('runtime-owner-boot-identity-unavailable');
  return canonicalDigest({
    platform,
    boot: commandText(result, 'stdout', { trim: true, invalid: 'replace' }),
  });
}
