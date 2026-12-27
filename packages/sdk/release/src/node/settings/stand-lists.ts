import {
  type AnyProgramSettings,
  type SettingAssignment,
  SettingsError,
  type SettingsOutcome,
} from 'stitchkit/program';
import type { ReleaseMemorySystemdProbe } from '../policy/release-memory-contract.ts';
import { changeableNodeSettings, takeOlderSettings } from './change.ts';
import { machineChecks, UNCHECKED_NODE_SETTINGS } from './checks.ts';
import { nodeFoldersAt, readNodeSettings } from './node-settings.ts';

/** A service of a stand and the list it belongs in; `null` takes it out of both. */
export interface StandListEntry {
  readonly unit: string;
  readonly list: 'pause-stands' | 'keep-stands' | null;
  readonly reason: string;
}

/**
 * Put the services of a stand into the lists a run asks before it stops one, or take them out.
 *
 * Every service is an entry of its own and all of them are written together, so two stands registered
 * at once keep each other's. `systemd`, when given, is asked whether it has a service that is added.
 */
export async function changeStandLists(input: {
  settingsDirectory: string;
  entries: readonly StandListEntry[];
  /** The slice of the stand: taken when the node names none, refused when it names another. */
  slice?: string;
  why: string;
  systemd?: ReleaseMemorySystemdProbe;
}): Promise<SettingsOutcome> {
  const folders = nodeFoldersAt(input.settingsDirectory);
  await takeOlderSettings(folders);
  const named = readNodeSettings(input.settingsDirectory, (settings) => ({
    pause: settings['pause-stands'],
    keep: settings['keep-stands'],
    slice: settings['stand-slice'],
  }));
  if (input.slice !== undefined && ![undefined, input.slice].includes(named.slice))
    throw new SettingsError(
      'REFUSED',
      `the node names stand-slice="${named.slice}", and this stand is placed in "${input.slice}"`,
    );
  const held = { 'pause-stands': named.pause, 'keep-stands': named.keep };
  const changes: SettingAssignment[] = [];
  for (const { unit, list, reason } of input.entries)
    for (const name of ['pause-stands', 'keep-stands'] as const)
      if (list === name) changes.push({ name, key: unit, value: reason });
      else if (Object.hasOwn(held[name], unit))
        changes.push({ name, key: unit, reset: true });
  if (input.slice !== undefined && named.slice === undefined)
    changes.push({ name: 'stand-slice', value: input.slice });
  if (changes.length === 0) return { changed: [], warnings: [] };
  const { systemd } = input;
  const settings: AnyProgramSettings = changeableNodeSettings({
    folders,
    checks:
      systemd === undefined
        ? UNCHECKED_NODE_SETTINGS
        : machineChecks({
            layoutFile: '',
            platform: 'linux',
            systemd,
            listed: () =>
              new Set([...Object.keys(named.pause), ...Object.keys(named.keep)]),
          }),
  });
  return settings.change(changes, { why: input.why });
}
