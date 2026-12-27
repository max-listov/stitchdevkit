import { readlinkOrNull, statOrNull } from '../../../src/fs-presence.ts';
import {
  letServicesEnterStateRoot,
  servicesEnterStateRoot,
} from '../node/state-root-access.ts';
import { writeNamedLauncher } from '../supervisor/named-launcher-files.ts';
import { writeServiceEnvironmentFile } from '../supervisor/service-environment-files.ts';
import type { RenderedDevStandUnit } from './render.ts';

type LaunchedUnit = Pick<RenderedDevStandUnit, 'unit' | 'named' | 'environmentFile'>;

/** What the units of a stand start from beside themselves: the link that names each and its environment. */
export async function writeLaunchFiles(
  stateRoot: string,
  units: readonly LaunchedUnit[],
): Promise<void> {
  if (units.some(({ named }) => named)) await letServicesEnterStateRoot(stateRoot);
  for (const { named } of units) if (named) await writeNamedLauncher(named);
  for (const { environmentFile } of units)
    await writeServiceEnvironmentFile(environmentFile);
}

/**
 * Whether all of it is there. A unit whose text is current still fails at its first instruction
 * once the state of the node was cleared or closed to its account, so the text alone does not say
 * that a stand needs no `apply`.
 */
export async function launchFilesInPlace(
  stateRoot: string,
  units: readonly LaunchedUnit[],
): Promise<boolean> {
  if (units.some(({ named }) => named) && !(await servicesEnterStateRoot(stateRoot)))
    return false;
  for (const { named, environmentFile } of units) {
    if (named && (await readlinkOrNull(named.link)) !== named.target) return false;
    if (environmentFile !== null && (await statOrNull(environmentFile.path)) === null)
      return false;
  }
  return true;
}
