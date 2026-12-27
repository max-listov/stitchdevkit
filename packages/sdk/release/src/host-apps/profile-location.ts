import { readlink } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { osAccountOf } from '../../../src/os-account.ts';
import { hostAppsPlatformPaths } from './paths.ts';

export async function resolveHostAppsProfileFile(input: {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  profileFile?: string;
}): Promise<string> {
  if (input.profileFile !== undefined) return path.resolve(input.profileFile);
  /* A run is started under another HOME by a gate or a service; its node is still the account's. */
  const home =
    input.homeDirectory ??
    ((input.platform ?? process.platform) === 'darwin' && process.geteuid !== undefined
      ? (await osAccountOf(process.geteuid())).home
      : undefined);
  const paths = hostAppsPlatformPaths({
    ...(input.platform ? { platform: input.platform } : {}),
    ...(home === undefined ? {} : { homeDirectory: home }),
  });
  if (path.basename(process.execPath) !== 'apps') return path.resolve(paths.profileFile);
  /* The installed program carries a link to the profile of its own node: the settings lie beside the
   * profile, not beside the link. */
  const own = await orNullWhenAbsent(() =>
    readlink(path.join(path.dirname(process.execPath), 'profile.json')),
  );
  return path.resolve(own ?? paths.profileFile);
}
