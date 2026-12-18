import path from 'node:path';
import { z } from 'zod';
import { DEV_SDK_VERSION_PATTERN } from './dev-sdk/contract.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

/** An entry of `overrides` or `resolutions` that reaches a package the SDK installs. */
interface DependencyOverride {
  field: 'overrides' | 'resolutions';
  /** The keys from the field down to the entry, as the manifest spells them. */
  path: string[];
  name: string;
  spec: string;
}

/** `zod@^4` is `zod`; `@scope/name@1` is `@scope/name`. */
function packageOf(token: string): string {
  const separator = token.indexOf('@', 1);
  return separator === -1 ? token : token.slice(0, separator);
}

/** The path segments of a yarn-style key, with a scope kept in one piece. */
function segmentsOf(key: string): string[] {
  const segments: string[] = [];
  for (const part of key.split('/')) {
    const previous = segments.at(-1);
    if (previous?.startsWith('@') && !previous.includes('/')) {
      segments[segments.length - 1] = `${previous}/${part}`;
    } else segments.push(part);
  }
  return segments;
}

const NestedSchema: z.ZodType<{ [key: string]: string | object }> = z.lazy(() =>
  z.record(z.string(), z.union([z.string(), NestedSchema])),
);
const FlatSchema = z.record(z.string(), z.string());

/**
 * Every `overrides` and `resolutions` entry that forces a version of a package the SDK
 * installs. An entry scoped to another package does not reach the SDK's copy and is not listed.
 */
export function sdkDependencyOverrides(
  manifest: unknown,
  names: ReadonlySet<string>,
): DependencyOverride[] {
  const found: DependencyOverride[] = [];
  const fields = z
    .object({ overrides: NestedSchema.optional(), resolutions: FlatSchema.optional() })
    .parse(manifest);
  const walk = (node: object, chain: string[], path: string[]): void => {
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'object' && value !== null) {
        walk(value, [...chain, packageOf(key)], [...path, key]);
        continue;
      }
      if (typeof value !== 'string') continue;
      // `"parent": { ".": "1.0.0" }` overrides the parent itself, within the parent's own scope.
      const itself = key === '.';
      const name = itself ? chain.at(-1) : packageOf(key);
      const scope = itself ? chain.slice(0, -1) : chain;
      if (
        name !== undefined &&
        names.has(name) &&
        (scope.length === 0 || scope.at(-1) === DEVKIT_PACKAGE_NAME)
      )
        found.push({ field: 'overrides', path: [...path, key], name, spec: value });
    }
  };
  if (fields.overrides) walk(fields.overrides, [], []);
  for (const [key, spec] of Object.entries(fields.resolutions ?? {})) {
    const segments = segmentsOf(key);
    const name = packageOf(segments.at(-1) ?? '');
    const parent = segments.at(-2);
    if (
      names.has(name) &&
      (parent === undefined ||
        parent === '**' ||
        parent === '*' ||
        parent === DEVKIT_PACKAGE_NAME)
    )
      found.push({ field: 'resolutions', path: [key], name, spec });
  }
  return found;
}

interface SdkRequirementsManifest {
  dependencies?: Record<string, string> | undefined;
  optionalDependencies?: Record<string, string> | undefined;
  peerDependencies?: Record<string, string> | undefined;
  peerDependenciesMeta?: Record<string, { optional?: boolean | undefined }> | undefined;
}

/**
 * The libraries an SDK manifest takes as required peers, by name, at their ranges. A peer is
 * the application's own copy, so the range is a requirement on that copy, not a version
 * the SDK installs for itself. It is its own list because the shape of a version string
 * never says which of the two a library is.
 */
export function sdkPeerRanges(manifest: SdkRequirementsManifest): Record<string, string> {
  return Object.fromEntries(
    Object.entries(manifest.peerDependencies ?? {}).filter(
      ([name]) => manifest.peerDependenciesMeta?.[name]?.optional !== true,
    ),
  );
}

/**
 * What an SDK manifest asks of the installation, by name: its dependencies and optional
 * dependencies at their exact versions, and each required peer at its range.
 */
export function sdkDependencyPins(
  manifest: SdkRequirementsManifest,
): Record<string, string> {
  return {
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
    ...sdkPeerRanges(manifest),
  };
}

/** The lowest version a range names, `4.6` as `4.6.0`; null when the spec is not a version range. */
function lowestVersionOf(spec: string): string | null {
  const found = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(spec);
  return found ? `${found[1]}.${found[2] ?? 0}.${found[3] ?? 0}` : null;
}

function satisfies(version: string, range: string): boolean {
  try {
    return Bun.semver.satisfies(version, range);
  } catch {
    // tolerates: a spec that is not a semver range (a dist-tag, a workspace or catalog reference) shares no version with a pin.
    return false;
  }
}

/**
 * Whether a manifest's spec for a package agrees with what the SDK asks of it. An exact pin is
 * agreed to by the same version only. A range is agreed to by a spec that shares a version with
 * it, so `^4`, `4.6.9` and `^4.6.8` agree with `^4.6.7` and `4.5.4` and `~4.5` do not. A spec that
 * names no version (a dist-tag, a workspace or catalog reference) cannot be judged here and agrees.
 */
export function specAgreesWithPin(spec: string, pin: string): boolean {
  if (SemanticVersionSchema.safeParse(pin).success) return spec === pin;
  const lowest = lowestVersionOf(spec);
  if (lowest === null) return true;
  return [lowestVersionOf(pin), lowest].some(
    (version) => version !== null && satisfies(version, pin) && satisfies(version, spec),
  );
}

/**
 * Whether a direct declaration agrees: as `specAgreesWithPin`, and an exact version newer than an
 * exact pin does too, because a project that is ahead of the SDK on a library is where
 * the project is meant to be, never a finding.
 */
export function declarationAgreesWithPin(spec: string, pin: string): boolean {
  if (specAgreesWithPin(spec, pin)) return true;
  return (
    SemanticVersionSchema.safeParse(pin).success &&
    SemanticVersionSchema.safeParse(spec).success &&
    Bun.semver.order(spec, pin) === 1
  );
}

/** A package the consumer previews, as its receipt and archive stand (`devkit preview`). */
export type PreviewPin =
  | { readonly status: 'intact'; readonly archive: string; readonly version: string }
  | { readonly status: 'invalid'; readonly reason: string };

/** Extract `<major.minor.patch>` from a `publishDevSdk` prerelease (`X.Y.Z-dev.s<12hex>`), or null. */
export function devSdkBaseVersion(version: string): string | null {
  if (!DEV_SDK_VERSION_PATTERN.test(version)) return null;
  const dash = version.indexOf('-');
  return dash === -1 ? null : version.slice(0, dash);
}

/**
 * Whether a preview archive's version satisfies what the SDK asks of `pin`. Local `publishDevSdk`
 * prereleases sort below their base release in SemVer, so their base `X.Y.Z` is compared against `pin`.
 */
export function previewVersionAgreesWithPin(version: string, pin: string): boolean {
  if (!SemanticVersionSchema.safeParse(version).success) return false;
  if (declarationAgreesWithPin(version, pin)) return true;
  if (SemanticVersionSchema.safeParse(pin).success && pin.includes('-')) return false;
  const base = devSdkBaseVersion(version);
  return base !== null && declarationAgreesWithPin(base, pin);
}

/**
 * Whether `spec`, written in the manifest `manifestFile`, is the pin of an intact preview of `name`
 * whose version the SDK's `pin` admits: the verified archive, not an arbitrary build.
 */
export function isPreviewPin(input: {
  manifestFile: string;
  name: string;
  spec: string;
  pin: string;
  previews: ReadonlyMap<string, PreviewPin>;
}): boolean {
  const preview = input.previews.get(input.name);
  return (
    preview?.status === 'intact' &&
    input.spec.startsWith('file:') &&
    path.resolve(path.dirname(input.manifestFile), input.spec.slice('file:'.length)) ===
      preview.archive &&
    previewVersionAgreesWithPin(preview.version, input.pin)
  );
}

/** Why a spec that points at a preview of the package is still not its verified pin, or nothing. */
function previewRefusal(
  name: string,
  pin: string,
  previews: ReadonlyMap<string, PreviewPin>,
): string {
  const preview = previews.get(name);
  if (preview === undefined) return '';
  if (preview.status === 'invalid')
    return ` (the preview of ${name} is not intact: ${preview.reason})`;
  return previewVersionAgreesWithPin(preview.version, pin)
    ? ` (not the archive of the preview of ${name})`
    : ` (the preview of ${name} is ${preview.version}, below what the SDK installs)`;
}

/**
 * The application forces the SDK's own dependencies away from the versions it was qualified on:
 * the refusal names the manifest, the field and the key, so the edit is a single line. The pin a
 * package preview writes to its own intact archive is the preview, not a force, and passes.
 */
export function assertNoDependencyOverrides(input: {
  manifestFile: string;
  manifest: unknown;
  pins: Readonly<Record<string, string>>;
  previews: ReadonlyMap<string, PreviewPin>;
}): void {
  const names = new Set(Object.keys(input.pins));
  const forced = sdkDependencyOverrides(input.manifest, names).filter((override) => {
    const pin = input.pins[override.name] ?? '';
    return (
      !specAgreesWithPin(override.spec, pin) &&
      !isPreviewPin({ ...input, name: override.name, spec: override.spec, pin })
    );
  });
  if (forced.length === 0) return;
  /* All of them at once: they are found one per run otherwise, and each run is an update. */
  throw new Error(
    `devkit-sdk-dependency-override: ${forced
      .map(
        (override) =>
          `${input.manifestFile} ${override.field}${override.path.map((key) => `["${key}"]`).join('')} forces ${override.name} to ${override.spec}, the SDK installs ${input.pins[override.name]}${previewRefusal(override.name, input.pins[override.name] ?? '', input.previews)}`,
      )
      .join(
        '; ',
      )}; remove the entr${forced.length === 1 ? 'y' : 'ies'}, or run the update with --align to have ${forced.length === 1 ? 'it' : 'them'} removed`,
  );
}
