import { z } from 'zod';
import sdk from '../../packages/sdk/package.json';
import { ReleaseVersionSchema } from '../../packages/sdk/src/release-version.ts';

const LatestSchema = z.object({ version: ReleaseVersionSchema });

/**
 * What a release says before its first stage when the StitchKit it ships is not the registry's
 * latest. DevKit pins StitchKit exactly, so a project that is already on the latest then installs
 * two copies until the next DevKit release. It is said and does not stop the release: a fix may
 * have to go out before the newer StitchKit is proved here.
 */
export async function stitchKitNotice(
  readLatest: () => Promise<string> = latestStitchKit,
  pinned: string = sdk.dependencies.stitchkit,
): Promise<string | null> {
  let latest: string;
  try {
    latest = await readLatest();
  } catch (error) {
    return `stitchkit-latest-unreadable: ${error instanceof Error ? error.message : String(error)}`;
  }
  return Bun.semver.order(latest, pinned) > 0
    ? `stitchkit-behind-latest: this release ships StitchKit ${pinned}, and the registry's latest is ${latest}; a project already on ${latest} will install both`
    : null;
}

async function latestStitchKit(): Promise<string> {
  const response = await fetch('https://registry.npmjs.org/stitchkit/latest', {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`the registry answered ${response.status}`);
  return LatestSchema.parse(await response.json()).version;
}
