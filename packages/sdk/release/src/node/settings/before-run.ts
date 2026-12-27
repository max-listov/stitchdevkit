import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadOnDemand } from '../../../../src/load-on-demand.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { nodeFoldersAt, olderSettingsFiles } from './node-settings.ts';
import { NODE_SETTINGS_FILE } from './places.ts';

/** A machine's settings belong to root; an account's belong to the account. */
export function mayWriteSettings(directory: string): boolean {
  return process.platform !== 'linux' || !directory.startsWith('/etc/')
    ? true
    : process.geteuid?.() === 0;
}

/**
 * Before a run asks for its place: move the settings of a node whose own DevKit is still an older one.
 *
 * A project takes a new version before its node does, and the command of that node cannot move
 * anything yet, so the first run that may write does. A run that may not is refused by the reader.
 */
export async function moveOlderSettingsBeforeRun(input: {
  profileFile?: string | undefined;
  report: (line: string) => void;
}): Promise<void> {
  const directory = path.dirname(
    await resolveHostAppsProfileFile(
      input.profileFile === undefined ? {} : { profileFile: input.profileFile },
    ),
  );
  if (existsSync(path.join(directory, NODE_SETTINGS_FILE))) return;
  if (olderSettingsFiles(directory).length === 0 || !mayWriteSettings(directory)) return;
  // load-on-demand: a run on a node that has moved already never loads the program of the settings.
  const { takeOlderSettings } = await loadOnDemand(() => import('./change.ts'));
  for (const line of await takeOlderSettings(nodeFoldersAt(directory)))
    input.report(`→ settings: ${line}`);
}
