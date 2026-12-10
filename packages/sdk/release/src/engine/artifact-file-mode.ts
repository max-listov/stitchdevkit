import { chmod, copyFile, link, stat } from 'node:fs/promises';
import type { ArtifactFileSource } from '../artifact/portable-artifact-verification.ts';

/**
 * The mode a delivered file takes in the release: readable, and executable when it was built
 * executable. Nothing else of the mode it travelled with is kept. The artifact is built on another
 * machine under whatever file creation mask that machine had, packed and unpacked with its modes
 * (`tar` and `copyFile` both keep them), so a build under umask `077` arrived `0600` and a unit
 * running as another account could not read its own code. Who may reach the release at all is
 * the deployment's barrier (`adoptDeploymentAccess`), not the file's mode.
 */
export function artifactFileMode(deliveredMode: number): number {
  return (deliveredMode & 0o111) === 0 ? 0o644 : 0o755;
}

/**
 * Whether a held file may be one file with the release that already has it.
 *
 * Only where nothing runs: a release of files is read by a server and written by nobody, so two
 * releases can name the same bytes and removing either leaves the other whole. Beside a process
 * the release gets its own copy, because a program may write where it was started.
 */
export async function placeArtifactFile(
  source: ArtifactFileSource,
  destination: string,
  share: boolean,
): Promise<void> {
  if (source.from === 'held' && share) {
    try {
      await link(source.file, destination);
      /* One inode with the held file: it takes the mode a copy would, whoever placed it first. */
      await chmod(destination, artifactFileMode((await stat(destination)).mode));
      return;
    } catch (error) {
      /* tolerates: a filesystem that cannot link here (another device, a link limit) gets a copy. */
      if (!(error instanceof Error && 'code' in error)) throw error;
      if (error.code !== 'EXDEV' && error.code !== 'EMLINK' && error.code !== 'EPERM')
        throw error;
    }
  }
  await copyFile(source.file, destination);
  await chmod(destination, artifactFileMode((await stat(source.file)).mode));
}
