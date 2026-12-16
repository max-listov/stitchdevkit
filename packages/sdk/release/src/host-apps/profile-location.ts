import path from 'node:path';
import { hostAppsPlatformPaths } from './paths.ts';

export async function resolveHostAppsProfileFile(input: {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  profileFile?: string;
}): Promise<string> {
  if (input.profileFile !== undefined) return path.resolve(input.profileFile);
  const paths = hostAppsPlatformPaths({
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
  });
  const installedProfile = path.join(path.dirname(process.execPath), 'profile.json');
  return path.resolve(
    path.basename(process.execPath) === 'apps' &&
      (await Bun.file(installedProfile).exists())
      ? installedProfile
      : paths.profileFile,
  );
}
