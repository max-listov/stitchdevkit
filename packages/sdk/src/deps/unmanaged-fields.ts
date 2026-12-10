import { z } from 'zod';
import type {
  ManifestDocument,
  PlannedDependencyChange,
  SkippedDependencyReport,
} from './upgrade-plan.ts';

/**
 * The places of a manifest that decide versions and that `devkit-deps` does not rewrite, named
 * in the plan instead of passed over in silence:
 *
 * - `peerDependencies`: the range a package promises its consumers. A planned move of the same
 *   package's own copy past that range is said beside it, because only a person can widen it.
 * - `overrides` and `resolutions` of the install root: `bun install` takes their version whatever
 *   a dependency's range says, so a dependency they name is held rather than rewritten to a
 *   version the install would not take.
 * - catalogs (`catalog`, `catalogs`, at the top or under `workspaces`): the version a `catalog:`
 *   dependency takes, upgraded by hand.
 */

export type UnmanagedSection =
  | 'peerDependencies'
  | 'overrides'
  | 'resolutions'
  | 'catalog'
  | 'catalogs';

const StringMapSchema = z.record(z.string(), z.unknown());
const VERSION_FIELDS: readonly ('overrides' | 'resolutions')[] = [
  'overrides',
  'resolutions',
];

function entriesOf(value: unknown): [string, unknown][] {
  const parsed = StringMapSchema.safeParse(value);
  return parsed.success ? Object.entries(parsed.data) : [];
}

function specText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** The package an `overrides` or `resolutions` key names: `name`, `name@range`, `**\/name`, `parent/@scope/name`. */
export function overriddenPackageName(key: string): string | null {
  const match = /(?:^|\/)((?:@[^/@]+\/)?[^/@]+)(?:@[^/]*)?$/u.exec(key);
  return match?.[1] ?? null;
}

/** What the root manifest overrides, by package name: the field, the key and its value. */
export function overriddenPackages(
  root: ManifestDocument | undefined,
): Map<string, string> {
  const overridden = new Map<string, string>();
  if (root === undefined) return overridden;
  for (const field of VERSION_FIELDS)
    for (const [key, value] of entriesOf(root.data[field])) {
      const name = overriddenPackageName(key);
      if (name !== null && !overridden.has(name))
        overridden.set(
          name,
          `${field}.${key} = ${specText(value)} in ${root.relativePath}`,
        );
    }
  return overridden;
}

function catalogEntries(
  root: ManifestDocument,
): { section: 'catalog' | 'catalogs'; name: string; spec: unknown }[] {
  const workspaces = StringMapSchema.safeParse(root.data.workspaces);
  const holders = [root.data, ...(workspaces.success ? [workspaces.data] : [])];
  const found: { section: 'catalog' | 'catalogs'; name: string; spec: unknown }[] = [];
  for (const holder of holders) {
    for (const [name, spec] of entriesOf(holder.catalog))
      found.push({ section: 'catalog', name, spec });
    for (const [catalog, members] of entriesOf(holder.catalogs))
      for (const [name, spec] of entriesOf(members))
        found.push({ section: 'catalogs', name: `${catalog}:${name}`, spec });
  }
  return found;
}

/** Every unmanaged entry of the install root's manifests, with why it is left as written. */
export function unmanagedEntries(input: {
  readonly manifests: readonly ManifestDocument[];
  readonly changes: readonly PlannedDependencyChange[];
}): SkippedDependencyReport[] {
  const skipped: SkippedDependencyReport[] = [];
  for (const doc of input.manifests) {
    for (const [packageName, value] of entriesOf(doc.data.peerDependencies)) {
      const spec = specText(value);
      const moved = input.changes.find(
        (change) =>
          change.relativeManifestPath === doc.relativePath &&
          change.packageName === packageName &&
          change.target !== undefined &&
          !Bun.semver.satisfies(change.target, spec),
      );
      skipped.push({
        relativeManifestPath: doc.relativePath,
        section: 'peerDependencies',
        packageName,
        spec,
        reason: `peerDependencies are the range this package promises its consumers, and devkit-deps does not move them${moved === undefined ? '' : `; this plan moves its own ${moved.section} copy to ${moved.target}, which the range excludes: widen it by hand if the package supports it`}`,
      });
    }
  }
  const root = input.manifests[0];
  if (root === undefined) return skipped;
  for (const field of VERSION_FIELDS)
    for (const [key, value] of entriesOf(root.data[field]))
      skipped.push({
        relativeManifestPath: root.relativePath,
        section: field,
        packageName: key,
        spec: specText(value),
        reason: `${field} decide the installed version whatever a range says, and devkit-deps does not move them; a dependency they name is held`,
      });
  for (const entry of catalogEntries(root))
    skipped.push({
      relativeManifestPath: root.relativePath,
      section: entry.section,
      packageName: entry.name,
      spec: specText(entry.spec),
      reason:
        'devkit-deps does not upgrade catalogs, and the dependencies that name catalog: are skipped with them; upgrade the catalog by hand',
    });
  return skipped;
}
