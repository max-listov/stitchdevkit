import { rename, symlink } from 'node:fs/promises';
import path from 'node:path';
import { pathExists, type ReleaseLayout } from '../layout.ts';

/** The engine observes its own atomic link mutations; a symlink alone does not finish activation. */
export function activationCurrent(
  layout: ReleaseLayout,
  targetSha: string,
  activeSha: string | null,
) {
  let currentSwitched = activeSha === targetSha;
  const switchCurrent = async (): Promise<void> => {
    if (currentSwitched) {
      throw new Error('Activation attempted to switch current more than once');
    }
    const nextLink = path.join(layout.runtimeRoot, `current.next-${targetSha}`);
    if (await pathExists(nextLink)) {
      throw new Error(`Activation link already exists: ${nextLink}`);
    }
    await symlink(path.relative(layout.runtimeRoot, layout.releaseRoot), nextLink);
    await rename(nextLink, layout.currentLink);
    currentSwitched = true;
  };
  const restoreCurrent = async (): Promise<void> => {
    if (!currentSwitched) {
      throw new Error('Activation attempted to restore current before switching it');
    }
    if (!activeSha) {
      throw new Error('Activation cannot restore current without a previous active SHA');
    }
    const previousRoot = path.join(layout.releasesRoot, activeSha);
    const nextLink = path.join(layout.runtimeRoot, `current.restore-${activeSha}`);
    if (await pathExists(nextLink)) {
      throw new Error(`Activation restore link already exists: ${nextLink}`);
    }
    await symlink(path.relative(layout.runtimeRoot, previousRoot), nextLink);
    await rename(nextLink, layout.currentLink);
    currentSwitched = false;
  };

  return { switchCurrent, restoreCurrent, isCurrentSwitched: () => currentSwitched };
}
