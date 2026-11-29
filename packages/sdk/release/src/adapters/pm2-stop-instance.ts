import { z } from 'zod';
import { canonicalDigest } from '../../../src/index.ts';
import { readObservedReleaseBinding } from '../contract/release-environment-prefix.ts';

const PriorReleaseBindingSchema = z.strictObject({
  prefix: z.string().min(1),
  sha: z.string().min(1),
  releaseRoot: z.string().min(1),
});

export const Pm2StopRowSchema = z.object({
  name: z.string(),
  pid: z.number().int().nonnegative(),
  pm_id: z.number().int().nonnegative(),
  priorReleaseBinding: PriorReleaseBindingSchema.optional(),
  pm2_env: z.object({
    status: z.string(),
    exit_code: z.number().int().nullable().optional(),
    kill_timeout: z.number().int().positive().optional(),
    pm_uptime: z.number().int().nonnegative(),
    restart_time: z.number().int().nonnegative(),
    pm_cwd: z.string(),
    pm_exec_path: z.string(),
    exec_interpreter: z.string().optional(),
    args: z.array(z.string()).optional(),
    node_args: z.union([z.string(), z.array(z.string())]).optional(),
    DEVKIT_RELEASE_SHA: z.string().optional(),
    DEVKIT_RELEASE_ROOT: z.string().optional(),
  }),
});
export type Pm2StopRow = z.infer<typeof Pm2StopRowSchema>;

const RawStopRowEnvelopeSchema = z.looseObject({
  priorReleaseBinding: z.unknown().optional(),
  pm2_env: z.looseObject({}),
});

/** Attach a complete prior-prefix release binding from raw `pm2_env` before stripping unknown keys. */
function withPriorReleaseBinding(raw: unknown): unknown {
  const envelope = RawStopRowEnvelopeSchema.safeParse(raw);
  if (!envelope.success || envelope.data.priorReleaseBinding !== undefined) return raw;
  const observed = readObservedReleaseBinding(envelope.data.pm2_env);
  if (!observed || observed.canonical) return raw;
  return {
    ...envelope.data,
    priorReleaseBinding: {
      prefix: observed.prefix,
      sha: observed.sha,
      releaseRoot: observed.releaseRoot,
    },
  };
}

export function parsePm2StopRow(raw: unknown): Pm2StopRow {
  return Pm2StopRowSchema.parse(withPriorReleaseBinding(raw));
}

export function safeParsePm2StopRow(raw: unknown) {
  return Pm2StopRowSchema.safeParse(withPriorReleaseBinding(raw));
}

export function pm2StopRowReleaseSha(row: Pm2StopRow): string | undefined {
  return row.pm2_env.DEVKIT_RELEASE_SHA ?? row.priorReleaseBinding?.sha;
}

export function pm2StopRowReleaseRoot(row: Pm2StopRow): string | undefined {
  return row.pm2_env.DEVKIT_RELEASE_ROOT ?? row.priorReleaseBinding?.releaseRoot;
}

export function stopInstanceDigest(row: Pm2StopRow): string {
  const { status: _status, exit_code: _exit, ...definition } = row.pm2_env;
  return canonicalDigest({
    name: row.name,
    pmId: row.pm_id,
    definition,
    ...(row.priorReleaseBinding ? { priorReleaseBinding: row.priorReleaseBinding } : {}),
  });
}

export function stopRow(raw: unknown, name: string): Pm2StopRow | undefined {
  const rows = z
    .array(z.looseObject({ name: z.string() }))
    .parse(raw)
    .filter((row) => row.name === name);
  if (rows.length > 1) throw new Error(`Duplicate managed PM2 process: ${name}`);
  return rows[0] ? parsePm2StopRow(rows[0]) : undefined;
}
