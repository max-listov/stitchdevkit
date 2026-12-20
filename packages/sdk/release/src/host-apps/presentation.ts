import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  ProjectPresentationAssetError,
  readProjectPresentationAsset,
} from '../../../quality/src/passport-presentation.ts';
import { withAnchoredFilePath } from '../../../src/anchored-path.ts';
import {
  type AllowedHardLinkCompanion,
  BoundedFileReadError,
  readBoundedRegularBytes,
} from '../../../src/bounded-file.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { RELEASE_CURRENT_LINK } from '../contract/static-site-contract.ts';
import { BUILD_WORKSPACE_DIR_NAME, getActiveReleaseSha } from '../engine/layout.ts';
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
import {
  anchoredRegularFileFingerprint,
  BoundedStatFingerprintCache,
} from './stat-fingerprint-cache.ts';

const PASSPORT_MAX_BYTES = 1_048_576;

const presentationAssetDigestCache = new BoundedStatFingerprintCache<
  Extract<HostAppPresentationAsset, { status: 'available' }>
>();
const releasePresentationCache = new BoundedStatFingerprintCache<{
  assetPath: string | null;
  assetFingerprint: string | null;
  result: ReleasePresentationRead | null;
}>();

/** The presentation an active release declares, with where its picture is read from. */
export type ReleasePresentationRead = {
  presentation: HostAppPresentation;
  releaseSha: string;
  releaseRoot: string;
  assetPath: string | null;
  /** Physical deployment root whose `build-workspace` may hold the one companion hard link of release files. */
  companionRoot?: string;
};

/** The presentation of every deployment whose active release declares one, by deployment key. */
export type HostAppsPresentations = ReadonlyMap<string, ReleasePresentationRead>;

function buildWorkspaceCompanion(
  runtimeRoot: string,
  relativePath: string,
): Omit<AllowedHardLinkCompanion, 'primaryPath'> {
  return {
    root: runtimeRoot,
    relativePath: path.join(BUILD_WORKSPACE_DIR_NAME, ...relativePath.split('/')),
  };
}

function presentationAssetRefusal(
  error: unknown,
): Extract<HostAppPresentationAsset, { status: 'unavailable' }>['reason'] {
  return error instanceof ProjectPresentationAssetError
    ? error.reason
    : 'asset-unreadable';
}

/**
 * Classify a `.passport.json` read failure for a deployment row: absence (`ENOENT`) leaves
 * presentation undeclared (`null`), while a security refusal or unreadable passport is reported
 * explicitly instead of collapsing to `null`.
 */
export function unavailablePassportPresentation(
  directory: string,
  releaseSha: string,
  error: unknown,
): ReleasePresentationRead | null {
  if (isMissing(error)) return null;
  const reason =
    error instanceof BoundedFileReadError && error.reason === 'hard-linked'
      ? 'hard-linked'
      : 'passport-unreadable';
  return {
    releaseSha,
    releaseRoot: directory,
    assetPath: null,
    presentation: {
      icon: null,
      asset: { status: 'unavailable', reason },
    },
  };
}

/**
 * Project a parsed `.passport.json` object into a `ReleasePresentationRead` anchored strictly to
 * `directory` (without following symlinks through `directory`).
 */
export async function readHostAppDirectoryPresentationFromPassport(
  directory: string,
  releaseSha: string,
  written: unknown,
  options?: { companionRoot?: string },
): Promise<ReleasePresentationRead | null> {
  const declared = presentationFromPassport(written);
  if (declared.status === 'absent') return null;
  if (declared.status === 'unreadable') {
    return {
      releaseSha,
      releaseRoot: directory,
      assetPath: null,
      presentation: {
        icon: null,
        asset: { status: 'unavailable', reason: 'passport-unreadable' },
      },
    };
  }
  if (declared.icon === null && declared.asset === null) return null;
  const companionRoot = options?.companionRoot;
  const read = {
    releaseSha,
    releaseRoot: directory,
    assetPath: declared.asset,
    ...(companionRoot !== undefined ? { companionRoot } : {}),
  };
  if (declared.asset === null)
    return { ...read, presentation: { icon: declared.icon, asset: null } };
  const assetRelPath = declared.asset;
  const assetCompanion =
    companionRoot !== undefined
      ? buildWorkspaceCompanion(companionRoot, assetRelPath)
      : undefined;
  const assetKey = `${directory}\0${companionRoot ?? ''}\0${assetRelPath}`;
  const assetFingerprint = await anchoredRegularFileFingerprint(directory, assetRelPath, {
    singleLink: true,
    ...(assetCompanion ? { allowedHardLinkCompanion: assetCompanion } : {}),
  });
  const cachedAsset = presentationAssetDigestCache.get(assetKey, assetFingerprint);
  if (cachedAsset.hit) {
    return { ...read, presentation: { icon: declared.icon, asset: cachedAsset.value } };
  }
  const asset = await readProjectPresentationAsset({
    root: directory,
    asset: assetRelPath,
    singleLink: true,
    ...(assetCompanion ? { allowedHardLinkCompanion: assetCompanion } : {}),
  })
    .then(async ({ bytes, mediaType }): Promise<HostAppPresentationAsset> => {
      const available: Extract<HostAppPresentationAsset, { status: 'available' }> = {
        status: 'available',
        sha256: sha256Hex(bytes),
        bytes: bytes.length,
        mediaType,
      };
      if (assetFingerprint !== null) {
        const after = await anchoredRegularFileFingerprint(directory, assetRelPath, {
          singleLink: true,
          ...(assetCompanion ? { allowedHardLinkCompanion: assetCompanion } : {}),
        });
        if (after === assetFingerprint) {
          presentationAssetDigestCache.set(assetKey, assetFingerprint, available);
        }
      }
      return available;
    })
    .catch(
      (error: unknown): HostAppPresentationAsset => ({
        status: 'unavailable',
        reason: presentationAssetRefusal(error),
      }),
    );
  return { ...read, presentation: { icon: declared.icon, asset } };
}

/**
 * What one release tree declares: `null` when its passport is absent or declares no icon/picture,
 * or an explicit `unavailable` presentation when the passport or picture cannot be read.
 */
export async function readHostAppReleasePresentation(
  runtimeRoot: string,
  releaseSha: string,
): Promise<ReleasePresentationRead | null> {
  const resolvedRuntimeRoot = path.resolve(runtimeRoot);
  const releaseRoot = path.join(resolvedRuntimeRoot, 'releases', releaseSha);
  const passportCompanion = buildWorkspaceCompanion(
    resolvedRuntimeRoot,
    RELEASE_PASSPORT_FILE,
  );
  const cacheKey = `${releaseRoot}\0${releaseSha}`;
  const passportFingerprint = await anchoredRegularFileFingerprint(
    releaseRoot,
    RELEASE_PASSPORT_FILE,
    {
      maxBytes: PASSPORT_MAX_BYTES,
      singleLink: true,
      allowedHardLinkCompanion: passportCompanion,
    },
  );
  const cached = releasePresentationCache.get(cacheKey, passportFingerprint);
  if (cached.hit) {
    if (cached.value.assetPath === null) return cached.value.result;
    const currentAssetFp = await anchoredRegularFileFingerprint(
      releaseRoot,
      cached.value.assetPath,
      {
        singleLink: true,
        allowedHardLinkCompanion: buildWorkspaceCompanion(
          resolvedRuntimeRoot,
          cached.value.assetPath,
        ),
      },
    );
    if (currentAssetFp !== null && currentAssetFp === cached.value.assetFingerprint) {
      return cached.value.result;
    }
  }
  let written: unknown;
  try {
    written = JSON.parse(
      (
        await withAnchoredFilePath(releaseRoot, RELEASE_PASSPORT_FILE, (file) =>
          readBoundedRegularBytes(file, PASSPORT_MAX_BYTES, {
            singleLink: true,
            allowedHardLinkCompanion: {
              ...passportCompanion,
              primaryPath: path.join(releaseRoot, RELEASE_PASSPORT_FILE),
            },
          }),
        )
      ).toString('utf8'),
    );
  } catch (error) {
    // tolerates: missing passport means undeclared; refusal or unreadable passport is reported explicitly in the row.
    return unavailablePassportPresentation(releaseRoot, releaseSha, error);
  }
  const result = await readHostAppDirectoryPresentationFromPassport(
    releaseRoot,
    releaseSha,
    written,
    { companionRoot: resolvedRuntimeRoot },
  );
  if (passportFingerprint !== null) {
    const afterPassportFp = await anchoredRegularFileFingerprint(
      releaseRoot,
      RELEASE_PASSPORT_FILE,
      {
        maxBytes: PASSPORT_MAX_BYTES,
        singleLink: true,
        allowedHardLinkCompanion: passportCompanion,
      },
    );
    if (afterPassportFp === passportFingerprint) {
      const assetPath = result?.assetPath ?? null;
      const assetFingerprint =
        assetPath !== null && result?.presentation.asset?.status === 'available'
          ? await anchoredRegularFileFingerprint(releaseRoot, assetPath, {
              singleLink: true,
              allowedHardLinkCompanion: buildWorkspaceCompanion(
                resolvedRuntimeRoot,
                assetPath,
              ),
            })
          : null;
      if (assetPath === null || assetFingerprint !== null) {
        releasePresentationCache.set(cacheKey, passportFingerprint, {
          assetPath,
          assetFingerprint,
          result,
        });
      }
    }
  }
  return result;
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
  const resolved = await Promise.all(
    catalog.deployments.map(
      async (deployment): Promise<[string, ReleasePresentationRead] | null> => {
        // The configured root can be a symlink. The release directories underneath it cannot.
        // tolerates: a deployment whose configured root cannot be opened has no readable presentation.
        const runtimeRoot = await realpath(deployment.runtimeRoot).catch(() => null);
        if (runtimeRoot === null) return null;
        const inventory = await createActiveRuntimeManifestInventoryReader({
          runtimeRoot,
        })();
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
        if (!releaseSha) return null;
        const read = await readHostAppReleasePresentation(runtimeRoot, releaseSha);
        return read ? [key, read] : null;
      },
    ),
  );
  const presentations = new Map<string, ReleasePresentationRead>();
  for (const entry of resolved) {
    if (entry !== null) presentations.set(entry[0], entry[1]);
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
    const assetCompanion =
      read.companionRoot !== undefined
        ? buildWorkspaceCompanion(read.companionRoot, read.assetPath)
        : undefined;
    picture = await readProjectPresentationAsset({
      root: read.releaseRoot,
      asset: read.assetPath,
      singleLink: true,
      ...(assetCompanion ? { allowedHardLinkCompanion: assetCompanion } : {}),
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
