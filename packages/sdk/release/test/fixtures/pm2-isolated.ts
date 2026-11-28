import path from 'node:path';
import {
  commandText,
  declaredEnvironment,
  requireExitZero,
  runFiniteCommand,
} from 'stitchdevkit';
import { z } from 'zod';

/*
 * The fields of `pm2 jlist` the packed fixtures read. They run as a consumer of the published
 * package, which does not export the engine's own PM2 reader, so they keep this narrow schema.
 */
const RowsSchema = z.array(
  z.object({
    name: z.string(),
    pid: z.number(),
    pm_id: z.number(),
    pm2_env: z.object({
      status: z.string(),
      restart_time: z.number(),
      exit_code: z.number().optional(),
      pm_cwd: z.string(),
      pm_exec_path: z.string(),
    }),
  }),
);

/** The `pm2` of an isolated home under `root`, run with that home and nothing of the caller's shell. */
export function isolatedPm2(root: string) {
  const environment = {
    PATH: Bun.env.PATH ?? '',
    HOME: root,
    PM2_HOME: path.join(root, 'pm2'),
  };
  const run = (args: string[], extra: Record<string, string> = {}) =>
    runFiniteCommand({
      argv: ['pm2', ...args],
      cwd: root,
      environment: declaredEnvironment({ ...environment, ...extra }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1048576 } },
      timeoutMs: 15000,
    });
  return {
    home: environment.PM2_HOME,
    run,
    async rows() {
      const result = await run(['jlist']);
      requireExitZero(result, 'read isolated PM2 rows');
      return RowsSchema.parse(JSON.parse(commandText(result, 'stdout', { trim: true })));
    },
  };
}
