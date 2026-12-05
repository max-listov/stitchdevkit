import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * The tightest `memory.max` on this process's cgroup path, in MiB, or `null`.
 *
 * A limit may sit on the scope or on any slice above it, so every ancestor is
 * read and the smallest wins. No cgroup v2, an unreadable file or `max` all mean
 * the same thing here: nothing this run can see bounds it.
 */
export async function cgroupMemoryLimitMb(
  input: { procCgroup?: string; cgroupRoot?: string } = {},
): Promise<number | null> {
  const procCgroup = input.procCgroup ?? '/proc/self/cgroup';
  const cgroupRoot = input.cgroupRoot ?? '/sys/fs/cgroup';
  // tolerates: a cgroup table that cannot be read; no limit is visible, so none is applied (the documented meaning of "nothing this run can see bounds it").
  const membership = await readFile(procCgroup, 'utf8').catch(() => null);
  const unified = membership
    ?.split('\n')
    .find((line) => line.startsWith('0::'))
    ?.slice(3)
    .trim();
  if (!unified) return null;
  let tightest: number | null = null;
  let current = unified;
  for (;;) {
    // tolerates: a memory.max that cannot be read; it bounds nothing this run can see.
    const raw = await readFile(
      path.join(cgroupRoot, current, 'memory.max'),
      'utf8',
    ).catch(() => null);
    const bytes = raw === null ? Number.NaN : Number(raw.trim());
    if (Number.isFinite(bytes) && bytes > 0) {
      const mb = Math.floor(bytes / (1024 * 1024));
      tightest = tightest === null ? mb : Math.min(tightest, mb);
    }
    if (current === '/' || current === '') break;
    current = path.posix.dirname(current);
  }
  return tightest;
}
