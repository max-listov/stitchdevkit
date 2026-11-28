import { z } from 'zod';
import { canonicalDigest } from '../../../src/index.ts';

export const Pm2StopRowSchema = z.object({
  name: z.string(),
  pid: z.number().int().nonnegative(),
  pm_id: z.number().int().nonnegative(),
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

export function stopInstanceDigest(row: Pm2StopRow): string {
  const { status: _status, exit_code: _exit, ...definition } = row.pm2_env;
  return canonicalDigest({ name: row.name, pmId: row.pm_id, definition });
}

export function stopRow(raw: unknown, name: string): Pm2StopRow | undefined {
  const rows = z
    .array(z.looseObject({ name: z.string() }))
    .parse(raw)
    .filter((row) => row.name === name);
  if (rows.length > 1) throw new Error(`Duplicate managed PM2 process: ${name}`);
  return rows[0] ? Pm2StopRowSchema.parse(rows[0]) : undefined;
}
