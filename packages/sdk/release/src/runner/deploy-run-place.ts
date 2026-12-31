import type { OperatorDeployMode } from '../transports/operator-deploy-mode.ts';

const LIGHTWEIGHT_DEPLOY_SUBCOMMANDS = new Set([
  'deployment-install',
  'prepare',
  'result',
  'plan',
  'recover-deployment-reservations',
  'recover-database-maintenance',
  'prewarm',
  'mirror-sync',
  'cancel',
  'verify',
  'gc',
]);

const LIGHTWEIGHT_DEPLOY_FLAGS = new Set([
  '--help',
  '-h',
  '--rollback',
  '--repair-history',
  '--reanchor-equivalent-history',
  '--actions',
  '--dispatched',
]);

/**
 * Whether a `deploy` invocation may execute heavy local source gates or producer builds
 * on this node and must therefore enter the shared `devkit run` queue.
 *
 * Read-only queries, history maintenance, rollbacks, help and hosted Actions dispatches
 * run no local gates or builds and bypass the queue.
 */
export function deployNeedsNodeRunPlace(
  args: readonly string[],
  defaultMode: OperatorDeployMode = 'direct',
): boolean {
  const first = args[0];
  if (first !== undefined && LIGHTWEIGHT_DEPLOY_SUBCOMMANDS.has(first)) return false;
  if (args.some((arg) => LIGHTWEIGHT_DEPLOY_FLAGS.has(arg))) return false;
  if (
    defaultMode === 'actions' &&
    !args.includes('--direct') &&
    !args.includes('--local')
  ) {
    return false;
  }
  return true;
}
