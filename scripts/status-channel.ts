import { z } from 'zod';
import { parseJsonOrNull } from '../packages/sdk/src/json-text.ts';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';
import { PUBLIC_RELEASE_REPOSITORY } from './publication-guard.ts';
import type { FleetNode, Line, ReadCommand } from './status-line.ts';

/**
 * What DevKit has published: the latest GitHub Release and the version npm serves as `latest`.
 *
 * A release puts the same signed archive in both places, so the two agree once it is finished. A
 * release that stopped between them is the one moment they differ, and that is said as bad: one
 * half of the consumers would otherwise install a version the other half cannot verify.
 */
const GithubReleaseSchema = z.object({ tagName: z.string().regex(/^v\d+\.\d+\.\d+$/) });
const NpmLatestSchema = z.object({ version: ReleaseVersionSchema });

type RegistryRead = (url: string) => Promise<unknown>;

const readRegistry: RegistryRead = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  return response.ok ? await response.json() : null;
};

export function interpretChannel(input: {
  github: string | null;
  npm: string | null;
}): Line {
  const { github, npm } = input;
  if (github === null || npm === null)
    return {
      subject: 'channel',
      state: 'unknown',
      detail: `GitHub Releases ${github ?? 'unreadable'}, npm ${npm ?? 'unreadable'}`,
    };
  return github === npm
    ? { subject: 'channel', state: 'ok', detail: `${github} on GitHub Releases and npm` }
    : {
        subject: 'channel',
        state: 'bad',
        detail: `GitHub Releases ${github}, npm ${npm}: a release stopped between them; run it again`,
      };
}

export async function readChannels(
  run: ReadCommand,
  registry: RegistryRead = readRegistry,
): Promise<{ lines: Line[]; published: string | null; nodes: FleetNode[] }> {
  const [release, latest] = await Promise.all([
    run([
      'gh',
      'release',
      'view',
      '--repo',
      PUBLIC_RELEASE_REPOSITORY,
      '--json',
      'tagName',
    ]),
    // tolerates: a registry that does not answer; the line then says npm is unreadable.
    registry('https://registry.npmjs.org/stitchdevkit/latest').catch(() => null),
  ]);
  const githubRelease = GithubReleaseSchema.safeParse(
    release.code === 0 ? parseJsonOrNull(release.out) : null,
  );
  const npmLatest = NpmLatestSchema.safeParse(latest);
  const github = githubRelease.success ? githubRelease.data.tagName.slice(1) : null;
  const npm = npmLatest.success ? npmLatest.data.version : null;
  return {
    lines: [interpretChannel({ github, npm })],
    published: github !== null && github === npm ? github : null,
    nodes: [{ label: 'publisher' }],
  };
}
