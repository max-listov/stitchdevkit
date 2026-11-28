import type { RuntimeGeneration } from '../runtime/generation-contract.ts';

/** The declared restart policy under the keys PM2 reads; absence keeps the supervisor default. */
export function pm2RestartPolicy(
  restart: RuntimeGeneration['process']['restart'],
): Record<string, number> {
  return {
    ...(restart?.maxMemoryBytes === undefined
      ? {}
      : { max_memory_restart: restart.maxMemoryBytes }),
    ...(restart?.minUptimeMs === undefined ? {} : { min_uptime: restart.minUptimeMs }),
    ...(restart?.maxRestarts === undefined ? {} : { max_restarts: restart.maxRestarts }),
    ...(restart?.backoffMs === undefined
      ? {}
      : { exp_backoff_restart_delay: restart.backoffMs }),
  };
}
