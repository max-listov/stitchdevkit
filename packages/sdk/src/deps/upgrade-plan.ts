import path from 'node:path';
import { z } from 'zod';
import type { DependencyPin } from '../../quality/src/passport-rules-schema.ts';
import { readBoundedRegularFile, readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { workspaceManifestFiles } from '../consumer-install-roots.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { DEVKIT_PACKAGE_NAME } from '../package-identity.ts';
import { isConcreteSemverPartial } from '../semantic-version.ts';

const MAX_MANIFEST_BYTES = 1_048_576;

export type UpgradeableDependencySection =
  | 'dependencies'
  | 'devDependencies'
  | 'optionalDependencies';

/** Dependency sections rewritten by `devkit-deps upgrade`; `peerDependencies` is intentionally excluded. */
export const UPGRADEABLE_SECTIONS: readonly UpgradeableDependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
];

const SKIPPED_SPEC_PREFIXES: readonly string[] = [
  'workspace:',
  'file:',
  'link:',
  'catalog:',
  'portal:',
  'git:',
  'git+',
  'http://',
  'https://',
  'github:',
  'npm:',
  'jsr:',
  'patch:',
];

const JsonRecordSchema = z.record(z.string(), z.unknown());
const DependencyMapSchema = z.record(z.string(), z.string());
const RootWorkspacesFieldSchema = z.looseObject({
  name: z.string().min(1).optional(),
  workspaces: z
    .union([z.array(z.string()), z.looseObject({ packages: z.array(z.string()) })])
    .optional(),
});

export interface ManifestDocument {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly workspaceRelDir: string | null;
  readonly packageName: string | null;
  readonly rawText: string;
  readonly indent: string;
  readonly trailingNewline: boolean;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface PlannedDependencyChange {
  readonly relativeManifestPath: string;
  readonly workspaceRelDir: string | null;
  readonly section: UpgradeableDependencySection;
  readonly packageName: string;
  readonly from: string;
  readonly to: string;
  readonly kind: 'upgraded' | 'pinned';
  readonly reason?: string;
}

export interface PinnedDependencyReport {
  readonly relativeManifestPath: string;
  readonly workspaceRelDir: string | null;
  readonly section: UpgradeableDependencySection;
  readonly packageName: string;
  readonly currentSpec: string;
  readonly pinnedRange: string;
  readonly pinKey: string;
  readonly reason: string;
  readonly changed: boolean;
}

export interface SkippedDependencyReport {
  readonly relativeManifestPath: string;
  readonly section: UpgradeableDependencySection;
  readonly packageName: string;
  readonly spec: string;
  readonly reason: string;
}

export type SemverRangePrefix = '^' | '~' | '=' | '';

function detectJsonIndent(rawText: string): string {
  const match = /\r?\n([ \t]+)"/u.exec(rawText);
  return match?.[1] ?? '  ';
}

function parseManifestDocument(input: {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly workspaceRelDir: string | null;
  readonly rawText: string;
}): ManifestDocument {
  const parsed = JsonRecordSchema.safeParse(parseJsonOrNull(input.rawText));
  if (!parsed.success) {
    throw new Error(`${input.relativePath} is not a valid JSON object`);
  }
  const nameField = parsed.data.name;
  const packageName =
    typeof nameField === 'string' && nameField.trim().length > 0
      ? nameField.trim()
      : null;
  return {
    absolutePath: input.absolutePath,
    relativePath: input.relativePath,
    workspaceRelDir: input.workspaceRelDir,
    packageName,
    rawText: input.rawText,
    indent: detectJsonIndent(input.rawText),
    trailingNewline: input.rawText.endsWith('\n'),
    data: parsed.data,
  };
}

/** Read root `package.json` plus every declared workspace member manifest via `workspaceManifestFiles`. */
export async function discoverProjectManifests(root: string): Promise<{
  readonly manifests: ManifestDocument[];
  readonly hasWorkspaces: boolean;
}> {
  const resolvedRoot = path.resolve(root);
  const rootManifestPath = path.join(resolvedRoot, 'package.json');
  const rootRaw = await readBoundedRegularFileOrNull(
    rootManifestPath,
    MAX_MANIFEST_BYTES,
  );
  if (rootRaw === null) {
    throw new Error(`package.json not found in ${resolvedRoot}`);
  }
  const rootDoc = parseManifestDocument({
    absolutePath: rootManifestPath,
    relativePath: 'package.json',
    workspaceRelDir: null,
    rawText: rootRaw,
  });
  const workspacesCheck = RootWorkspacesFieldSchema.safeParse(rootDoc.data);
  const workspacesField = workspacesCheck.success
    ? workspacesCheck.data.workspaces
    : undefined;
  const workspacePatterns = Array.isArray(workspacesField)
    ? workspacesField
    : (workspacesField?.packages ?? []);
  const hasWorkspaces = workspacePatterns.length > 0;

  const memberPaths = hasWorkspaces ? await workspaceManifestFiles(resolvedRoot) : [];
  const manifests: ManifestDocument[] = [rootDoc];
  for (const memberPath of memberPaths) {
    const relativePath = path.relative(resolvedRoot, memberPath).replaceAll('\\', '/');
    const workspaceRelDir = path.posix.dirname(relativePath);
    const memberRaw = await readBoundedRegularFile(memberPath, MAX_MANIFEST_BYTES);
    manifests.push(
      parseManifestDocument({
        absolutePath: memberPath,
        relativePath,
        workspaceRelDir,
        rawText: memberRaw,
      }),
    );
  }
  return { manifests, hasWorkspaces };
}

/** Return the skipped protocol prefix (e.g. `workspace:`, `file:`) when `spec` is not an npm registry version. */
export function skippedSpecProtocol(spec: string): string | null {
  const trimmed = spec.trim();
  for (const prefix of SKIPPED_SPEC_PREFIXES) {
    if (trimmed.startsWith(prefix)) return prefix;
  }
  return null;
}

/**
 * Parse a simple upgradeable SemVer range (`^1.2.3`, `~1.2.3`, `=1.2.3`, `1.2.3`, `1.2.x`) into
 * its preserved prefix, or return `null` for wildcards, dist-tags, or compound ranges.
 */
export function parseUpgradeableSemverPrefix(spec: string): SemverRangePrefix | null {
  const trimmed = spec.trim();
  if (trimmed.length === 0) return null;
  let prefix: SemverRangePrefix = '';
  let rest = trimmed;
  if (trimmed.startsWith('^')) {
    prefix = '^';
    rest = trimmed.slice(1);
  } else if (trimmed.startsWith('~')) {
    prefix = '~';
    rest = trimmed.slice(1);
  } else if (trimmed.startsWith('=')) {
    prefix = '=';
    rest = trimmed.slice(1);
  }
  if (rest.length === 0) return null;
  return isConcreteSemverPartial(rest) ? prefix : null;
}

/**
 * Format the upgraded version spec while preserving `^`/`~`/exact prefixes.
 *
 * `stitchdevkit` always stays pinned to an exact SemVer without `^` or `~` to preserve artifact
 * binding verification.
 */
export function formatUpgradedSpec(
  packageName: string,
  prefix: SemverRangePrefix,
  targetVersion: string,
): string {
  if (packageName === DEVKIT_PACKAGE_NAME) return targetVersion;
  return `${prefix}${targetVersion}`;
}

/**
 * Resolve a declared `.passport.json` pin for `(workspaceRelDir, packageName)`, checking the
 * workspace-scoped `<workspace-rel>:<pkg>` entry before falling back to the global `<pkg>` entry.
 */
export function lookupDependencyPin(
  pins: Readonly<Record<string, DependencyPin>> | undefined,
  workspaceRelDir: string | null,
  packageName: string,
): { readonly key: string; readonly pin: DependencyPin } | null {
  if (pins === undefined) return null;
  if (workspaceRelDir !== null) {
    const scopedKey = `${workspaceRelDir}:${packageName}`;
    if (Object.hasOwn(pins, scopedKey)) {
      const pin = pins[scopedKey];
      if (pin !== undefined) return { key: scopedKey, pin };
    }
  }
  if (Object.hasOwn(pins, packageName)) {
    const pin = pins[packageName];
    if (pin !== undefined) return { key: packageName, pin };
  }
  return null;
}

/** Extract the string entries of one upgradeable dependency section, or `null` if absent. */
export function readUpgradeableSection(
  doc: ManifestDocument,
  section: UpgradeableDependencySection,
): Readonly<Record<string, string>> | null {
  const rawSection = doc.data[section];
  if (rawSection === undefined) return null;
  const parsed = DependencyMapSchema.safeParse(rawSection);
  if (!parsed.success) {
    throw new Error(`${doc.relativePath} has a non-string entry in ${section}`);
  }
  return parsed.data;
}

/** Rewrite only targeted dependency specs inside `doc`, preserving indentation and trailing newline. */
export function renderUpdatedManifest(
  doc: ManifestDocument,
  updates: ReadonlyArray<{
    readonly section: UpgradeableDependencySection;
    readonly packageName: string;
    readonly to: string;
  }>,
): string {
  const nextRoot: Record<string, unknown> = { ...doc.data };
  const sectionCopies = new Map<UpgradeableDependencySection, Record<string, string>>();
  for (const update of updates) {
    let copy = sectionCopies.get(update.section);
    if (copy === undefined) {
      const existing = readUpgradeableSection(doc, update.section);
      copy = existing === null ? {} : { ...existing };
      sectionCopies.set(update.section, copy);
      nextRoot[update.section] = copy;
    }
    copy[update.packageName] = update.to;
  }
  const serialized = JSON.stringify(nextRoot, null, doc.indent);
  return doc.trailingNewline ? `${serialized}\n` : serialized;
}
