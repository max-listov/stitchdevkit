import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from './fs-presence.ts';
import { VendoredArchiveSchema } from './vendored-archive-schema.ts';
import { moveArchive } from './vendored-archives-move.ts';
import { gh, versionOf } from './vendored-release-assets.ts';

/**
 * Where a project declares the archives it vendors from another project's releases: the typed
 * client of a service, a UI kit, anything installed from a `file:` archive in the tree.
 *
 * Such an archive is invisible to `bun outdated` and to the DevKit update, so "every dependency
 * on its latest" could not be checked, and each project kept its own script that looked up the
 * release, downloaded the archive, compared a sum and rewrote its manifests. One release round of
 * five projects moved four such archives by hand, with a sum compared by eye each time.
 */
export const VENDORED_ARCHIVES_FILE = '.devkit/vendored-archives.json';
export type VendoredArchive = z.infer<typeof VendoredArchiveSchema>;

export const VendoredArchivesDeclarationSchema = z.strictObject({
  schema: z.literal('vendored-archives/v1'),
  archives: z.array(VendoredArchiveSchema).min(1),
});

/** The latest release of a source, as far as one archive is concerned. */
export interface ReleaseListing {
  tag: string;
  assets: readonly string[];
}

/** How the command reaches the releases; the production one is `gh`, a test passes its own. */
export interface ReleaseSource {
  latest(repository: string): Promise<ReleaseListing>;
  /** Optional multi-release listing used when filtering by tag prefix or matching asset name. */
  list?(repository: string, limit?: number): Promise<readonly ReleaseListing[]>;
  /** Download the named assets of a release into `directory`. */
  download(input: {
    repository: string;
    tag: string;
    assets: readonly string[];
    directory: string;
  }): Promise<void>;
}

/** GitHub releases through the `gh` command the operator is signed in with. */
export const githubReleaseSource: ReleaseSource = {
  async latest(repository) {
    const listing = z
      .object({
        tagName: z.string().min(1),
        assets: z.array(z.object({ name: z.string() })),
      })
      .parse(
        JSON.parse(
          await gh(['release', 'view', '-R', repository, '--json', 'tagName,assets']),
        ),
      );
    return { tag: listing.tagName, assets: listing.assets.map((asset) => asset.name) };
  },
  async list(repository, limit = 20) {
    const rows = z
      .array(
        z.object({
          tag_name: z.string().min(1),
          draft: z.boolean().optional(),
          assets: z.array(z.object({ name: z.string() })),
        }),
      )
      .parse(
        JSON.parse(await gh(['api', `repos/${repository}/releases?per_page=${limit}`])),
      );
    return rows
      .filter((row) => row.draft !== true)
      .map((row) => ({
        tag: row.tag_name,
        assets: row.assets.map((asset) => asset.name),
      }));
  },
  async download({ repository, tag, assets, directory }) {
    await gh([
      'release',
      'download',
      tag,
      '-R',
      repository,
      '-D',
      directory,
      ...assets.flatMap((asset) => ['-p', asset]),
    ]);
  },
};

/** Numeric comparison of dotted versions; a missing part counts as zero. */
export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export type VendoredArchiveState =
  | {
      status: 'current' | 'behind' | 'ahead';
      current: string;
      latest: string;
      tag: string;
    }
  | {
      status: 'missing' | 'ambiguous';
      found: readonly string[];
      latest: string | null;
      tag: string;
    }
  | {
      status: 'no-release-asset';
      tag: string;
      availableAssets?: readonly string[];
    };

export interface VendoredArchiveReport {
  archive: VendoredArchive;
  state: VendoredArchiveState;
}

export async function readVendoredArchives(
  root: string,
): Promise<z.infer<typeof VendoredArchivesDeclarationSchema> | null> {
  const file = path.join(root, VENDORED_ARCHIVES_FILE);
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (text === null) return null;
  const parsed = VendoredArchivesDeclarationSchema.safeParse(JSON.parse(text));
  if (!parsed.success)
    throw new Error(
      `${VENDORED_ARCHIVES_FILE} is not a vendored archives declaration: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    );
  return parsed.data;
}

async function vendoredVersions(root: string, archive: VendoredArchive) {
  const directory = path.join(root, archive.directory);
  const names = await readdir(directory).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  return names.sort().flatMap((name) => {
    const version = versionOf(archive.asset, name);
    return version === null ? [] : [{ name, version }];
  });
}

function offeredVersionInRelease(
  archive: VendoredArchive,
  release: ReleaseListing,
): string | undefined {
  return release.assets
    .map((name) => versionOf(archive.asset, name))
    .filter((version): version is string => version !== null)
    .sort(compareVersions)
    .at(-1);
}

async function resolveReleaseForArchive(
  source: ReleaseSource,
  archive: VendoredArchive,
): Promise<{
  release: ReleaseListing;
  offered: string | undefined;
  availableAssets: readonly string[];
}> {
  const { repository, tagPrefix } = archive.source;
  const latest = await source.latest(repository);
  const latestMatchesPrefix = !tagPrefix || latest.tag.startsWith(tagPrefix);
  const latestOffered = latestMatchesPrefix
    ? offeredVersionInRelease(archive, latest)
    : undefined;
  if (latestOffered !== undefined) {
    return { release: latest, offered: latestOffered, availableAssets: [] };
  }
  if (source.list) {
    const listed = await source.list(repository);
    const matchingPrefix = tagPrefix
      ? listed.filter((candidate) => candidate.tag.startsWith(tagPrefix))
      : listed;
    for (const candidate of matchingPrefix) {
      const candidateOffered = offeredVersionInRelease(archive, candidate);
      if (candidateOffered !== undefined) {
        return { release: candidate, offered: candidateOffered, availableAssets: [] };
      }
    }
    const representative = matchingPrefix[0] ?? latest;
    return {
      release: representative,
      offered: undefined,
      availableAssets: representative.assets.filter((name) => name.endsWith('.tgz')),
    };
  }
  return {
    release: latest,
    offered: undefined,
    availableAssets: latest.assets.filter((name) => name.endsWith('.tgz')),
  };
}

/** Where each declared archive stands against the latest matching release of its source. */
export async function inspectVendoredArchives(input: {
  root: string;
  source?: ReleaseSource;
}): Promise<VendoredArchiveReport[]> {
  const declaration = await readVendoredArchives(input.root);
  if (declaration === null)
    throw new Error(
      `${VENDORED_ARCHIVES_FILE} is not there: this project declares no vendored archive`,
    );
  const source = input.source ?? githubReleaseSource;
  return await Promise.all(
    declaration.archives.map(async (archive): Promise<VendoredArchiveReport> => {
      const { release, offered, availableAssets } = await resolveReleaseForArchive(
        source,
        archive,
      );
      if (offered === undefined)
        return {
          archive,
          state: {
            status: 'no-release-asset',
            tag: release.tag,
            ...(availableAssets.length > 0 ? { availableAssets } : {}),
          },
        };
      const found = await vendoredVersions(input.root, archive);
      if (found.length !== 1 || !found[0])
        return {
          archive,
          state: {
            status: found.length === 0 ? 'missing' : 'ambiguous',
            found: found.map((entry) => entry.name),
            latest: offered,
            tag: release.tag,
          },
        };
      const order = compareVersions(found[0].version, offered);
      return {
        archive,
        state: {
          status: order < 0 ? 'behind' : order > 0 ? 'ahead' : 'current',
          current: found[0].version,
          latest: offered,
          tag: release.tag,
        },
      };
    }),
  );
}

export function describeVendoredArchive(report: VendoredArchiveReport): string {
  const { archive, state } = report;
  const where = `${archive.name} (${archive.source.repository})`;
  switch (state.status) {
    case 'current':
      return `✓ ${where} ${state.current} is the latest release's`;
    case 'behind':
      return `✗ ${where} ${state.current} is behind ${state.latest} (release ${state.tag}): run with --update`;
    case 'ahead':
      return `✗ ${where} ${state.current} is newer than the latest release's ${state.latest} (release ${state.tag}): the vendored archive came from no release`;
    case 'missing':
      return `✗ ${where} no archive matching ${archive.asset} in ${archive.directory}`;
    case 'ambiguous':
      return pendingMove(archive, state) === null
        ? `✗ ${where} ${archive.directory} holds ${state.found.join(', ')}: keep one`
        : `✗ ${where} ${archive.directory} holds ${state.found.join(', ')}: an update stopped before it finished; run with --update to finish it`;
    case 'no-release-asset': {
      const hint =
        state.availableAssets && state.availableAssets.length > 0
          ? ` (found .tgz assets: ${state.availableAssets.join(', ')})`
          : '';
      return `✗ ${where} release ${state.tag} has no asset matching ${archive.asset}${hint}`;
    }
  }
}

export interface VendoredArchiveUpdate {
  name: string;
  from: string;
  to: string;
  manifests: readonly string[];
}

/**
 * Move every archive that is behind to the latest release's, checked against the sum the release
 * publishes: download into a private directory, compare, copy beside the old one, point every
 * manifest that named the old file at the new one, then remove the old file. A sum that does not
 * match stops the update before the project is touched.
 */
export async function updateVendoredArchives(input: {
  root: string;
  source?: ReleaseSource;
  /** Said as each archive is moved, so a later failure does not hide what already changed. */
  onMoved?: (update: VendoredArchiveUpdate) => void;
}): Promise<VendoredArchiveUpdate[]> {
  const source = input.source ?? githubReleaseSource;
  const reports = await inspectVendoredArchives({ root: input.root, source });
  const updates: VendoredArchiveUpdate[] = [];
  for (const { archive, state } of reports) {
    const move = pendingMove(archive, state);
    if (move === null) continue;
    try {
      const update = await moveArchive({ root: input.root, source, archive, ...move });
      updates.push(update);
      input.onMoved?.(update);
    } catch (error) {
      const moved =
        updates.length === 0
          ? 'no other archive was moved'
          : `already moved: ${updates.map((update) => `${update.from} → ${update.to}`).join(', ')}`;
      throw new Error(
        `${archive.name}: ${error instanceof Error ? error.message : String(error)}; ${moved}`,
        { cause: error },
      );
    }
  }
  return updates;
}

/**
 * The move an archive owes: from the vendored version to the latest one when it is behind, and the
 * same move finished when an earlier one stopped after placing the new archive beside the old one.
 */
function pendingMove(
  archive: VendoredArchive,
  state: VendoredArchiveState,
): { from: string; to: string; tag: string } | null {
  if (state.status === 'behind')
    return {
      from: archive.asset.replace('{version}', state.current),
      to: archive.asset.replace('{version}', state.latest),
      tag: state.tag,
    };
  if (state.status !== 'ambiguous' || state.latest === null || state.found.length !== 2)
    return null;
  const to = archive.asset.replace('{version}', state.latest);
  const from = state.found.find((name) => name !== to);
  return state.found.includes(to) && from !== undefined
    ? { from, to, tag: state.tag }
    : null;
}
