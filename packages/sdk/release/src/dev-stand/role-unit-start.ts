import { commandText } from '../../../src/command.ts';
import { startSystemdUnit } from '../adapters/systemd-unit-start.ts';
import { type DevStandRole, DevStandRunnerRefusal } from './contract.ts';
import { type DevStandHostDriver, requireSystemctlZero } from './host-driver.ts';
import { devStandInstalledUnit } from './role-units.ts';

/** The bound of a role's `systemctl start`, before the handshake it waits for. */
const DEV_STAND_START_TIMEOUT_MS = 60_000;

/**
 * Starts one role's unit the way every unit this package manages is started (`startSystemdUnit`:
 * a unit that fell into its start limit is forgotten first). A role with a handshake is started
 * when its process says so, so its start may take its handshake budget on top of the ordinary
 * bound of a systemctl call. A scheduled role's start is its timer's: the timer starts the runs.
 * Returns the unit it started.
 */
export async function startDevStandRoleUnit(
  standId: string,
  role: DevStandRole,
  driver: DevStandHostDriver,
): Promise<string> {
  const unit = devStandInstalledUnit(standId, role);
  const timeoutMs = DEV_STAND_START_TIMEOUT_MS + (role.handshake?.timeoutMs ?? 0);
  const systemctl = async (args: readonly string[]) => {
    const outcome = await driver.runSystemctl(args, { timeoutMs });
    requireSystemctlZero(outcome, `systemctl ${args.join(' ')}`);
    return commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
  };
  try {
    await startSystemdUnit(unit, {
      query: systemctl,
      run: async (args) => {
        await systemctl(args);
      },
    });
    return unit;
  } catch (error) {
    if (error instanceof DevStandRunnerRefusal) throw error;
    throw new DevStandRunnerRefusal(
      'dev-stand-command-failed',
      error instanceof Error ? error.message : String(error),
    );
  }
}
