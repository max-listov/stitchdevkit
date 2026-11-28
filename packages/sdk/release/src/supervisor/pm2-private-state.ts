import { constants } from 'node:fs';
import { type FileHandle, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/index.ts';
import { pm2Home } from './pm2-home.ts';

/**
 * PM2 persists app environments in its daemon and its dump, so its home closes to its own account
 * before it receives private values. `environment` is the PM2 CLI environment the caller runs PM2
 * with (`pm2CliEnvironment`), so the home closed is the home PM2 uses.
 */
export async function protectPm2PrivateState(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const home = pm2Home(environment);
  if (!path.isAbsolute(home) || path.parse(home).root === path.resolve(home))
    throw new Error('Private PM2 state requires a bounded absolute home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const directory = await open(
    home,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const metadata = await directory.stat();
    if (!metadata.isDirectory() || metadata.uid !== process.geteuid?.())
      throw new Error('Private PM2 home must belong to the supervisor account');
    await directory.chmod(0o700);
    for (const name of ['dump.pm2', 'dump.pm2.bak']) {
      let file: FileHandle;
      try {
        file = await open(
          path.join(home, name),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      try {
        const metadata = await file.stat();
        if (
          !metadata.isFile() ||
          metadata.nlink !== 1 ||
          metadata.uid !== process.geteuid?.()
        )
          throw new Error('Private PM2 dump must be one regular supervisor-owned file');
        await file.chmod(0o600);
      } finally {
        await file.close();
      }
    }
  } finally {
    await directory.close();
  }
}
