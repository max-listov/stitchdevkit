import { rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { readlinkOrNull } from '../../../src/fs-presence.ts';
import { isProcessNameLink, type NamedLauncher } from './named-launcher.ts';

/*
 * The links of `named-launcher.ts` on disk. Rendering a unit needs none of this, and a project's
 * `devkit.dev.ts` loads the renderer.
 */
const PROCESS_NAMES_DIRECTORY_MODE = 0o755;

/** The file a unit's program runs: the runtime a service's link leads to, any other program itself. */
export async function launchedFile(program: string): Promise<string> {
  if (!isProcessNameLink(program)) return program;
  return (await readlinkOrNull(program)) ?? program;
}

/** Puts the link in place, or leads the one that is there to this runtime by one rename. */
export async function writeNamedLauncher({ link, target }: NamedLauncher): Promise<void> {
  if ((await readlinkOrNull(link)) === target) return;
  await mkdirExactMode(path.dirname(link), {
    mode: PROCESS_NAMES_DIRECTORY_MODE,
    recursive: true,
  });
  const staged = `${link}.${process.pid}.new`;
  await rm(staged, { force: true });
  await symlink(target, staged);
  await rename(staged, link);
}
