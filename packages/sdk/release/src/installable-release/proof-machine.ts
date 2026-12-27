import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { currentProcessEnvironment } from '../../../src/command.ts';
import {
  type InstallerSystem,
  type ProductInstallerDeclaration,
  readInstallerDeclaration,
} from './installer.ts';

/** What the installer says of itself for this computer, or `null` when it says nothing or has no program here. */
export function installerPartsHere(installer: ProductInstallerDeclaration | undefined) {
  if (installer === undefined) return null;
  const { systems, partsOf } = readInstallerDeclaration(installer);
  const system = systems.find(
    (name: InstallerSystem) => name === `${process.platform}-${process.arch}`,
  );
  return system === undefined ? null : { ...partsOf(system), system };
}

async function permits(file: string, mode: number): Promise<boolean> {
  try {
    await access(file, mode);
    return true;
  } catch {
    // tolerates: absent or closed to this account; both answers mean the same to the caller.
    return false;
  }
}

/**
 * Programs the proof itself needs. `ps` is how the end of a process group is seen, and only when the
 * group does not go at once: without it a sound installer failed on a slow machine and passed on a
 * fast one, so it is asked for before anything runs.
 */
async function missingPrograms(): Promise<readonly string[]> {
  const folders = (currentProcessEnvironment().PATH ?? '').split(path.delimiter);
  const found = await Promise.all(
    folders.map((folder) => permits(path.join(folder, 'ps'), constants.X_OK)),
  );
  return [
    ...((await permits('/bin/bash', constants.X_OK)) ? [] : ['/bin/bash']),
    ...(found.includes(true) ? [] : ['ps (package procps)']),
  ];
}

/**
 * Why nothing can be proved on this machine under this account, or `null`. Asked before the first
 * installation, so a machine that is refused is left as it was.
 */
export async function whyNotHere(input: {
  /** The `install.sh` of every release the proof would run. */
  readonly installers: readonly string[];
  readonly platform?: NodeJS.Platform;
  /** The folder of the machine's applications on macOS. */
  readonly applications?: string;
}): Promise<string | null> {
  const missing = await missingPrograms();
  if (missing.length > 0)
    return `this machine has no ${missing.join(' and no ')}; the proof cannot tell when an installer it stopped is gone`;
  if ((input.platform ?? process.platform) !== 'darwin') return null;
  const applications = input.applications ?? '/Applications';
  if (!(await permits(applications, constants.W_OK))) return null;
  const texts = await Promise.all(input.installers.map((file) => readFile(file, 'utf8')));
  /*
   * `~/Applications` is inside the home folder and each check has its own. The machine's folder is
   * one for all of them: an application installed by one check is found by the next.
   */
  return texts.some((text) => /(?<![\w}~])\/Applications\b/u.test(text))
    ? `install.sh names /Applications and this account may write there, so every clean home folder would share one installed application; run the proof under an account that cannot write to ${applications}`
    : null;
}
