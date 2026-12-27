import { commandText, runFiniteCommand } from '../../../../src/command.ts';
import { startSystemdUnit } from '../../adapters/systemd-unit-start.ts';
import type { DevStandRoleDeclaration } from './contract.ts';
import { DevStandError } from './errors.ts';

type SystemdRole = Extract<DevStandRoleDeclaration, { kind: 'systemd' }>;

/**
 * Starts a stand role's unit the way every unit this package manages is started
 * (`startSystemdUnit`), each `systemctl` call bounded by the role's start timeout; any failure is
 * the role's `role-start-failed`.
 */
export async function startSystemdRoleUnit(
  role: SystemdRole,
  systemctl: string,
): Promise<void> {
  /* A unit that fell into its start limit is forgotten first (`startSystemdUnit`). */
  const call = async (args: readonly string[]) => {
    const result = await runFiniteCommand({
      argv: [systemctl, ...args],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 16_384 } },
      timeoutMs: role.startTimeoutMs,
    });
    if (result.exitCode !== 0) {
      throw new DevStandError(
        'role-start-failed',
        `systemctl ${args.join(' ')} exited ${result.exitCode ?? 'signal'}`,
      );
    }
    return commandText(result, 'stdout', { trim: false, invalid: 'replace' });
  };
  try {
    await startSystemdUnit(role.unit, {
      query: call,
      run: async (args) => {
        await call(args);
      },
    });
  } catch (error) {
    if (error instanceof DevStandError) throw error;
    throw new DevStandError(
      'role-start-failed',
      error instanceof Error ? error.message : String(error),
    );
  }
}
