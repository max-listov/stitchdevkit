import { realpath, stat, statfs } from 'node:fs/promises';
import { z } from 'zod';
import { RunWorkloadError } from './workload/errors.ts';

export const RunDiskReservationSchema = z.strictObject({
  root: z.string().startsWith('/'),
  filesystem: z.string().min(1),
  bytes: z.number().int().positive(),
});
type RunDiskReservation = z.infer<typeof RunDiskReservationSchema>;
export const RunCacheAccessSchema = z.strictObject({
  root: z.string().startsWith('/'),
  filesystem: z.string().min(1),
  inode: z.string().min(1),
  mode: z.enum(['writer', 'maintenance']),
});
export type RunCacheAccess = z.infer<typeof RunCacheAccessSchema>;
export interface RunDiskRequest {
  scratchRoot: string;
  bytes: number;
  reserveBytes: number;
}
export interface RunDiskMeasurement {
  root: string;
  filesystem: string;
  freeBytes: number;
}

/** Identity and capacity are measured at the actual write root, never the registry. */
export async function measureRunDisk(root: string): Promise<RunDiskMeasurement> {
  const canonical = await realpath(root);
  const before = await stat(canonical, { bigint: true });
  if (!before.isDirectory())
    throw new RunWorkloadError('run-admission-disk-root-invalid');
  const capacity = await statfs(canonical, { bigint: true });
  const after = await stat(root, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino)
    throw new RunWorkloadError('run-admission-disk-root-changed');
  const freeBytes = Number(capacity.bavail * capacity.bsize);
  z.number().int().nonnegative().parse(freeBytes);
  return { root: canonical, filesystem: String(before.dev), freeBytes };
}

export async function measureRunCache(input: {
  root: string;
  mode: RunCacheAccess['mode'];
}): Promise<RunCacheAccess> {
  const root = await realpath(input.root);
  const identity = await stat(root, { bigint: true });
  if (!identity.isDirectory())
    throw new RunWorkloadError('run-admission-cache-root-invalid');
  return RunCacheAccessSchema.parse({
    root,
    filesystem: String(identity.dev),
    inode: String(identity.ino),
    mode: input.mode,
  });
}

/** Full allocations are subtracted conservatively, including bytes already materialised. */
export function runDiskRefusal(input: {
  request: RunDiskRequest;
  measured: RunDiskMeasurement;
  held: readonly { disk?: RunDiskReservation }[];
}): { reason: string; detail: string } | null {
  const bytes = z.number().int().positive().parse(input.request.bytes);
  const reserve = z.number().int().nonnegative().parse(input.request.reserveBytes);
  if (reserve > 0 && input.held.some((entry) => !entry.disk))
    return {
      reason: 'run-admission-disk-unverifiable',
      detail:
        'An active participant has no disk reservation; drain it before reserve admission.',
    };
  const held = input.held.reduce(
    (sum, entry) =>
      entry.disk?.filesystem === input.measured.filesystem ? sum + entry.disk.bytes : sum,
    0,
  );
  const required = reserve + held + bytes;
  if (!Number.isSafeInteger(required))
    throw new RunWorkloadError('run-admission-disk-overflow');
  return input.measured.freeBytes >= required
    ? null
    : {
        reason: 'run-admission-disk-insufficient',
        detail: `filesystem=${input.measured.filesystem}; free=${input.measured.freeBytes} B; reserve=${reserve} B; held=${held} B; requested=${bytes} B; required=${required} B`,
      };
}
