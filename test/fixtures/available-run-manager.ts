import type { RunEnvelopeManager } from '../../packages/sdk/release/src/run/envelope-stop.ts';
import { runProcess } from './run-process.ts';

/**
 * Which systemd manager, if any, will place a process in a scope here.
 *
 * A node with no session bus has no user manager, and a container may have
 * neither. A proof that needs a real cgroup asks first and says what it found,
 * rather than passing on a machine where it proved nothing.
 */
export async function probeAvailableRunManager(input: {
  platform: NodeJS.Platform;
  uid: number | undefined;
  attempt: (manager: RunEnvelopeManager) => Promise<boolean>;
}): Promise<RunEnvelopeManager | null> {
  if (input.platform !== 'linux') return null;
  // Root qualifies the system scopes used by the release; a user bus can also be alive.
  const managers: readonly RunEnvelopeManager[] =
    input.uid === 0 ? ['system', 'user'] : ['user', 'system'];
  for (const manager of managers) {
    if (await input.attempt(manager)) return manager;
  }
  return null;
}

/** Resolved once per file at import: the first manager that places a scope, or `null`. */
export const AVAILABLE_RUN_MANAGER = await probeAvailableRunManager({
  platform: process.platform,
  uid: process.getuid?.(),
  attempt: async (manager) => {
    const result = await runProcess(
      ['systemd-run', `--${manager}`, '--scope', '--quiet', '--collect', '--', 'true'],
      process.cwd(),
      { timeoutMs: 120_000 },
    );
    return result.exitCode === 0;
  },
});

/**
 * What this host lacks for a proof that needs a real scope, or `null` when it has it: the shape
 * `testRequiring` takes, so a gate that demanded the native lane fails on a host without a
 * manager instead of passing by skipping the proof.
 */
export const MISSING_RUN_MANAGER =
  AVAILABLE_RUN_MANAGER === null
    ? 'a systemd manager that places a transient scope (systemd-run --scope)'
    : null;
