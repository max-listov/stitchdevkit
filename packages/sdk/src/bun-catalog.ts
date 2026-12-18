import { z } from 'zod';

const CatalogEntriesSchema = z.record(z.string(), z.string());
const CatalogsSchema = z.record(z.string(), CatalogEntriesSchema);

/** A declaration that takes its version from a workspace catalog (`catalog:` or `catalog:<name>`). */
export function isCatalogSpec(spec: string | undefined): spec is string {
  return spec?.startsWith('catalog:') === true;
}

/**
 * The catalog a workspace root serves `catalog` from, and where it is written in the root manifest.
 * Bun keeps the default one as `catalog` and the named ones in `catalogs`, under `workspaces` or at
 * the top of the manifest, and reads the first container that holds the catalog: a `workspaces`
 * catalog hides one of the same name at the top, whole, not entry by entry.
 */
function catalogLocation(root: unknown, catalog: string) {
  if (typeof root !== 'object' || root === null) return null;
  const workspaces: unknown = Reflect.get(root, 'workspaces');
  const containers: Array<{ value: object; prefix: string[] }> = [];
  if (typeof workspaces === 'object' && workspaces !== null && !Array.isArray(workspaces))
    containers.push({ value: workspaces, prefix: ['workspaces'] });
  containers.push({ value: root, prefix: [] });
  for (const { value, prefix } of containers) {
    if (catalog === 'default') {
      const entries = CatalogEntriesSchema.safeParse(Reflect.get(value, 'catalog'));
      if (entries.success) return { entries: entries.data, path: [...prefix, 'catalog'] };
    }
    const named = CatalogsSchema.safeParse(Reflect.get(value, 'catalogs'));
    const entries = named.success ? named.data[catalog] : undefined;
    if (entries) return { entries, path: [...prefix, 'catalogs', catalog] };
  }
  return null;
}

/**
 * What a `catalog:` or `catalog:<name>` declaration stands for: the entry of the workspace root's
 * catalog and where in the root manifest it is written (`catalog:` and `catalog:default` are the
 * default catalog). Null when the spec is not a catalog reference or the root has no such entry.
 */
export function bunCatalogEntry(
  root: unknown,
  name: string,
  spec: string,
): { value: string; path: string[] } | null {
  if (!isCatalogSpec(spec)) return null;
  const catalog = spec.slice('catalog:'.length).trim() || 'default';
  const location = catalogLocation(root, catalog);
  const value = location?.entries[name];
  return location === null || value === undefined
    ? null
    : { value, path: [...location.path, name] };
}
