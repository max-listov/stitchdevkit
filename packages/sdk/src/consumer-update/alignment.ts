import path from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { z } from 'zod';
import {
  declarationAgreesWithPin,
  isPreviewPin,
  type PreviewPin,
  sdkDependencyOverrides,
  specAgreesWithPin,
} from '../consumer-dependency-overrides.ts';

const SECTIONS = z.enum([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]).options;
const EDIT = { formattingOptions: { insertSpaces: true, tabSize: 2 } };

/** Where a project's manifests disagree with what the suite installs for itself or asks of the project's own copy. */
const AlignmentFindingSchema = z.strictObject({
  /** The manifest, relative to the consumer root. */
  file: z.string().min(1),
  kind: z.enum(['direct-dependency', 'override', 'undeclared-import']),
  name: z.string().min(1),
  /** The path inside the manifest, e.g. `dependencies.stitchkit` or `overrides.zod`. */
  at: z.string().min(1),
  current: z.string().min(1),
  required: z.string().min(1),
});
type AlignmentFinding = z.infer<typeof AlignmentFindingSchema>;

export const ConsumerAlignmentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Whether the update rewrote the manifests; otherwise the findings are a report. */
  applied: z.boolean(),
  findings: z.array(AlignmentFindingSchema),
});
export type ConsumerAlignment = z.infer<typeof ConsumerAlignmentSchema>;

interface Located extends AlignmentFinding {
  path: string[];
}

function declared(manifest: unknown, pins: Readonly<Record<string, string>>) {
  const found: Array<{ section: string; name: string; spec: string }> = [];
  if (typeof manifest !== 'object' || manifest === null) return found;
  for (const section of SECTIONS) {
    const entries: unknown = Reflect.get(manifest, section);
    const parsed = z.record(z.string(), z.string()).safeParse(entries);
    if (!parsed.success) continue;
    for (const [name, spec] of Object.entries(parsed.data))
      if (name in pins) found.push({ section, name, spec });
  }
  return found;
}

const CatalogEntriesSchema = z.record(z.string(), z.string());
const CatalogsSchema = z.record(z.string(), CatalogEntriesSchema);

/**
 * Where a workspace root keeps its Bun catalogs: the default one as `catalog` and the named ones as
 * `catalogs`, each under `workspaces` or at the top of the manifest. Both places are read by `bun install`.
 */
function catalogLocations(root: unknown, catalog: string) {
  if (typeof root !== 'object' || root === null) return [];
  const workspaces: unknown = Reflect.get(root, 'workspaces');
  const containers: Array<{ value: object; prefix: string[] }> = [];
  if (typeof workspaces === 'object' && workspaces !== null && !Array.isArray(workspaces))
    containers.push({ value: workspaces, prefix: ['workspaces'] });
  containers.push({ value: root, prefix: [] });
  const found: Array<{ entries: Record<string, string>; path: string[] }> = [];
  for (const { value, prefix } of containers) {
    if (catalog === 'default') {
      const entries = CatalogEntriesSchema.safeParse(Reflect.get(value, 'catalog'));
      if (entries.success)
        found.push({ entries: entries.data, path: [...prefix, 'catalog'] });
    }
    const named = CatalogsSchema.safeParse(Reflect.get(value, 'catalogs'));
    const entries = named.success ? named.data[catalog] : undefined;
    if (entries) found.push({ entries, path: [...prefix, 'catalogs', catalog] });
  }
  return found;
}

/**
 * What a `catalog:` or `catalog:<name>` declaration stands for: the entry of the workspace root's catalog
 * and where in the root manifest it is written. Null when the spec is not a catalog reference or the root
 * has no such entry (a dangling reference is `bun install`'s to refuse, not a disagreement with a pin).
 */
function catalogEntry(root: unknown, name: string, spec: string) {
  if (!spec.startsWith('catalog:')) return null;
  const catalog = spec.slice('catalog:'.length).trim() || 'default';
  for (const { entries, path } of catalogLocations(root, catalog)) {
    const value = entries[name];
    if (value !== undefined) return { value, path: [...path, name] };
  }
  return null;
}

/**
 * Every direct declaration of a package the suite pins, and every override that forces one, that
 * disagrees with the pin: an exact pin is agreed to by the same version (a direct declaration may be
 * newer), a peer range by any spec that shares a version with it. An override that agrees is not a finding.
 *
 * A declaration `catalog:` or `catalog:<name>` is the version of that entry in the workspace root's
 * catalogs, and is judged as that version. When it disagrees the finding is the catalog entry, in the
 * root manifest, once however many members point at it: the entry is where the version is written, and
 * replacing the reference with a literal would take the member out of the catalog it chose.
 */
export function findAlignment(input: {
  /** The manifests in play, by path relative to the consumer root. */
  manifests: Readonly<Record<string, string>>;
  /** Manifests whose direct declarations are held to the pins (those that declare the package). */
  boundaries: ReadonlySet<string>;
  pins: Readonly<Record<string, string>>;
  /** The workspace root's manifest and its path relative to the consumer root; where catalogs are read. */
  root?: { file: string; text: string };
  /** The consumer root the manifest paths are relative to. */
  consumerRoot: string;
  /** The consumer's package previews: a spec pinning an intact one is the preview, never a finding. */
  previews: ReadonlyMap<string, PreviewPin>;
}): Located[] {
  const findings: Located[] = [];
  const previewPin = (file: string, name: string, spec: string, pin: string) =>
    isPreviewPin({
      manifestFile: path.join(input.consumerRoot, file),
      name,
      spec,
      pin,
      previews: input.previews,
    });
  const names = new Set(Object.keys(input.pins));
  const rootManifest: unknown = input.root ? parse(input.root.text) : null;
  for (const [file, text] of Object.entries(input.manifests)) {
    const manifest: unknown = parse(text);
    if (input.boundaries.has(file))
      for (const entry of declared(manifest, input.pins)) {
        const required = input.pins[entry.name];
        if (required === undefined) continue;
        if (entry.spec.startsWith('catalog:')) {
          const catalog = catalogEntry(rootManifest, entry.name, entry.spec);
          if (catalog === null || input.root === undefined) continue;
          const at = catalog.path.join('.');
          if (
            !declarationAgreesWithPin(catalog.value, required) &&
            !findings.some((found) => found.file === input.root?.file && found.at === at)
          )
            findings.push({
              file: input.root.file,
              kind: 'direct-dependency',
              name: entry.name,
              at,
              current: catalog.value,
              required,
              path: catalog.path,
            });
          continue;
        }
        if (
          !declarationAgreesWithPin(entry.spec, required) &&
          !previewPin(file, entry.name, entry.spec, required)
        )
          findings.push({
            file,
            kind: 'direct-dependency',
            name: entry.name,
            at: `${entry.section}.${entry.name}`,
            current: entry.spec,
            required,
            path: [entry.section, entry.name],
          });
      }
    for (const override of sdkDependencyOverrides(manifest, names)) {
      const required = input.pins[override.name];
      if (
        required !== undefined &&
        !specAgreesWithPin(override.spec, required) &&
        !previewPin(file, override.name, override.spec, required)
      )
        findings.push({
          file,
          kind: 'override',
          name: override.name,
          at: `${override.field}.${override.path.join('.')}`,
          current: override.spec,
          required,
          path: [override.field, ...override.path],
        });
    }
  }
  return findings;
}

/** The manifest text with the findings applied: a direct declaration set to the pin, an override removed. */
export function applyAlignment(text: string, findings: readonly Located[]): string {
  let result = text;
  for (const finding of findings)
    result = applyEdits(
      result,
      modify(
        result,
        finding.path,
        finding.kind === 'override' ? undefined : finding.required,
        EDIT,
      ),
    );
  /* An override object this emptied states nothing. */
  for (const field of ['overrides', 'resolutions']) {
    const document: unknown = parse(result);
    const value =
      typeof document === 'object' && document !== null
        ? Reflect.get(document, field)
        : undefined;
    if (typeof value === 'object' && value !== null && Object.keys(value).length === 0)
      result = applyEdits(result, modify(result, [field], undefined, EDIT));
  }
  return result;
}

export function publicFinding(finding: Located): AlignmentFinding {
  const { path: _path, ...rest } = finding;
  return rest;
}
