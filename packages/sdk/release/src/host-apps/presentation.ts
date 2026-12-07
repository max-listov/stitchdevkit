import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  ProjectPresentationAssetError,
  readProjectPresentationAsset,
} from '../../../quality/src/passport-presentation.ts';
import { withAnchoredFilePath } from '../../../src/anchored-path.ts';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { RELEASE_CURRENT_LINK } from '../contract/static-site-contract.ts';
import { getActiveReleaseSha } from '../engine/layout.ts';
import { createActiveRuntimeManifestInventoryReader } from '../read-only/active-runtime-manifest-inventory.ts';
import {
  presentationFromPassport,
  RELEASE_PASSPORT_FILE,
} from '../release/passport-read.ts';
import { readHostAppsCatalog } from './catalog.ts';
import type { HostAppRow } from './contract.ts';
import type {
  HostAppPresentation,
  HostAppPresentationAsset,
  HostAppPresentationAssetRead,
} from './presentation-contract.ts';
import { deploymentKey } from './row-projection.ts';

const PASSPORT_MAX_BYTES = 1_048_576;

/** The presentation an active release declares, with where its picture is read from. */
export type ReleasePresentationRead = {
  presentation: HostAppPresentation;
  releaseSha: string;
  releaseRoot: string;
  assetPath: string | null;
};

/** The presentation of every deployment whose active release declares one, by deployment key. */
export type HostAppsPresentations = ReadonlyMap<string, ReleasePresentationRead>;

function presentationAssetRefusal(
  error: unknown,
): Extract<HostAppPresentationAsset, { status: 'unavailable' }>['reason'] {
  return error instanceof ProjectPresentationAssetError
    ? error.reason
    : 'asset-unreadable';
}

/**
 * Project a parsed `.passport.json` object into a `ReleasePresentationRead` anchored strictly to
 * `directory` (without following symlinks through `directory`).
 */
export async function readHostAppDirectoryPresentationFromPassport(
  directory: string,
  releaseSha: string,
  written: unknown,
): Promise<ReleasePresentationRead | null> {
  const declared = presentationFromPassport(written);
  if (declared.status !== 'declared') return null;
  if (declared.icon === null && declared.asset === null) return null;
  const read = { releaseSha, releaseRoot: directory, assetPath: declared.asset };
  if (declared.asset === null)
    return { ...read, presentation: { icon: declared.icon, asset: null } };
  const asset = await readProjectPresentationAsset({
    root: directory,
    asset: declared.asset,
    singleLink: true,
  })
    .then(
      ({ bytes, mediaType }): HostAppPresentationAsset => ({
        status: 'available',
        sha256: sha256Hex(bytes),
        bytes: bytes.length,
        mediaType,
      }),
    )
    .catch(
      (error: unknown): HostAppPresentationAsset => ({
        status: 'unavailable',
        reason: presentationAssetRefusal(error),
      }),
    );
  return { ...read, presentation: { icon: declared.icon, asset } };
}

/** What one release tree declares, or `null` when its passport declares none or cannot be read. */
export async function readHostAppReleasePresentation(
  runtimeRoot: string,
  releaseSha: string,
): Promise<ReleasePresentationRead | null> {
  const releaseRoot = path.join(runtimeRoot, 'releases', releaseSha);
  let written: unknown;
  try {
    written = JSON.parse(
      (
        await withAnchoredFilePath(releaseRoot, RELEASE_PASSPORT_FILE, (file) =>
          readBoundedRegularBytes(file, PASSPORT_MAX_BYTES, { singleLink: true }),
        )
      ).toString('utf8'),
    );
  } catch {
    // tolerates: a release tree whose passport cannot be read shows no presentation; its identity is judged elsewhere.
    return null;
  }
  return readHostAppDirectoryPresentationFromPassport(releaseRoot, releaseSha, written);
}

const ZERO_RELEASE_SHA = '0'.repeat(40);

/**
 * Fallback release SHA for presentation reads when active-manifest inventory is unsettled
 * or missing: prefer the live `current` link target, then the latest catalog release.
 */
export async function resolveFallbackPresentationReleaseSha(
  runtimeRoot: string,
  releases: ReadonlyArray<{ releaseSha: string }>,
): Promise<string | null> {
  const currentLink = path.join(runtimeRoot, RELEASE_CURRENT_LINK);
  const releasesRoot = path.join(runtimeRoot, 'releases');
  try {
    const sha = await getActiveReleaseSha({ currentLink, releasesRoot });
    if (sha !== null) {
      const directory = await realpath(currentLink);
      if (
        directory === path.join(releasesRoot, sha) &&
        (await stat(directory)).isDirectory()
      ) {
        return sha;
      }
    }
  } catch (error) {
    // tolerates: a missing or unreadable current link falls back to the last catalog release.
    if (!isMissing(error)) {
      return releases.at(-1)?.releaseSha ?? null;
    }
  }
  return releases.at(-1)?.releaseSha ?? null;
}

/**
 * The presentation of every deployment in the catalog whose active release (or served/latest
 * release when active-manifest inventory is unsettled) declares one.
 *
 * Asked of the catalog and each deployment's active-release index, not of a snapshot: a reader that
 * started a second ago answers the same as one that has run for a week.
 */
export async function readHostAppsPresentations(
  catalogFile: string,
): Promise<HostAppsPresentations> {
  const catalog = await readHostAppsCatalog(catalogFile);
  const presentations = new Map<string, ReleasePresentationRead>();
  for (const deployment of catalog.deployments) {
    // The configured root can be a symlink. The release directories underneath it cannot.
    // tolerates: a deployment whose configured root cannot be opened has no readable presentation.
    const runtimeRoot = await realpath(deployment.runtimeRoot).catch(() => null);
    if (runtimeRoot === null) continue;
    const inventory = await createActiveRuntimeManifestInventoryReader({ runtimeRoot })();
    const key = deploymentKey(deployment.identity);
    const active =
      inventory.status === 'ok'
        ? inventory.deployments.find(
            (entry) => deploymentKey(entry.manifest.identity) === key,
          )
        : undefined;
    const releaseSha =
      active?.manifest.releaseSha ??
      (await resolveFallbackPresentationReleaseSha(runtimeRoot, deployment.releases));
    if (!releaseSha) continue;
    const read = await readHostAppReleasePresentation(runtimeRoot, releaseSha);
    if (read) presentations.set(key, read);
  }
  return presentations;
}

/**
 * Add the release's presentation when it belongs to the release named by the row, or when the
 * row carries the unsettled zero SHA and the presentation was read from the served/latest release.
 */
export function withHostAppPresentation(
  row: HostAppRow,
  presentations: HostAppsPresentations,
): HostAppRow {
  const read = presentations.get(deploymentKey(row.identity));
  return read &&
    (row.releaseSha === read.releaseSha || row.releaseSha === ZERO_RELEASE_SHA)
    ? { ...row, presentation: read.presentation }
    : row;
}

/** The picture with `sha256`, read again from the release that declares it and checked against the sum. */
export async function readHostAppsPresentationAsset(
  presentations: HostAppsPresentations,
  sha256: string,
): Promise<HostAppPresentationAssetRead> {
  const schema = 'host-apps-presentation-asset/v1';
  const read = presentations
    .values()
    .find(
      (entry) =>
        entry.presentation.asset?.status === 'available' &&
        entry.presentation.asset.sha256 === sha256,
    );
  if (!read || read.assetPath === null)
    return { schema, status: 'presentation-asset-unknown', sha256 };
  let picture: Awaited<ReturnType<typeof readProjectPresentationAsset>>;
  try {
    picture = await readProjectPresentationAsset({
      root: read.releaseRoot,
      asset: read.assetPath,
      singleLink: true,
    });
  } catch (error) {
    return {
      schema,
      status: 'presentation-asset-unavailable',
      sha256,
      reason: presentationAssetRefusal(error),
    };
  }
  const { bytes, mediaType } = picture;
  const actualSha256 = sha256Hex(bytes);
  if (actualSha256 !== sha256)
    return { schema, status: 'presentation-asset-digest-mismatch', sha256, actualSha256 };
  return {
    schema,
    status: 'resolved',
    sha256,
    bytes: bytes.length,
    mediaType,
    base64: Buffer.from(bytes).toString('base64'),
  };
}

/** Share a catalog pass only among callers admitted before it starts. */
export function createHostAppsPresentationAssetReader(
  readPresentations: () => Promise<HostAppsPresentations>,
): (sha256: string) => Promise<HostAppPresentationAssetRead> {
  let idle = Promise.resolve();
  let queued: Promise<HostAppsPresentations> | undefined;
  return async (sha256) => {
    if (!queued) {
      queued = idle
        .then(() => setImmediate())
        .then(() => {
          queued = undefined;
          return readPresentations();
        });
      // tolerates: a failed scan rejects its callers and the queue can start the next pass.
      idle = queued.then(
        () => undefined,
        () => undefined,
      );
    }
    return readHostAppsPresentationAsset(await queued, sha256);
  };
}
