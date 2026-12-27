import { InstallableReleaseError } from './error.ts';

/** Bun does not pack its license, and whoever gives Bun on has to give that on too. */
const LICENSES = 'https://github.com/oven-sh/bun/raw';

async function answer(url: string): Promise<Response> {
  const reason = await fetch(url).then(
    (response) => (response.ok ? response : `HTTP ${response.status}`),
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  if (typeof reason !== 'string') return reason;
  throw new InstallableReleaseError(
    'installable-release-file-missing',
    `${url} did not arrive: ${reason}`,
  );
}

/**
 * The `LICENSE.md` of a version of Bun, from its repository or from `source`. A release whose program is compiled by
 * Bun gives it on in a file of its own, or as `bun` of `releaseLicenses`.
 */
export async function readBunLicense(
  version: string,
  source: string = LICENSES,
): Promise<string> {
  return await (await answer(`${source}/bun-v${version}/LICENSE.md`)).text();
}
