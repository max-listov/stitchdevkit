import { z } from 'zod';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';

export const MaintenancePm2ConfigSchema = z
  .strictObject({
    publisherRoot: z.string(),
    repositoryRoot: z.string(),
    runtimeRoot: z.string(),
    environmentFile: z.string(),
    stateFile: z.string(),
    databaseFile: z.string(),
    eventsFile: z.string(),
    oldSha: z.string(),
    sha: z.string(),
    loopback: z.string().regex(/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/),
    backendPort: z.number().int().min(1).max(65535),
    webPort: z.number().int().min(1).max(65535),
    fault: z.enum([
      'none',
      'legacy-boundary',
      'lifecycle',
      'wrong-adoption',
      'wrong-generation',
      'pre-stopped',
      'short-timeout',
      'bad-exit',
      'sigkill',
      'group-remains',
      'late-detached',
      'browser',
      'late-browser',
      'post-sql',
      'row-drift',
      'daemon-drift',
      'enter-restart',
    ]),
    plan: ComponentReleasePlanSchema,
  })
  .refine((config) => config.backendPort !== config.webPort, {
    error: 'maintenance backend and web need distinct ports',
  });
export type MaintenancePm2Config = z.infer<typeof MaintenancePm2ConfigSchema>;
export const MaintenancePm2StateSchema = z.strictObject({
  surface: z.enum(['active', 'inactive']),
});
export const MAINTENANCE_PM2_NAMES = ['maintenance-backend', 'maintenance-web'];
