import path from 'node:path';
import { z } from 'zod';
import type { DependencyPin } from '../../quality/src/passport-rules-schema.ts';
import { readBoundedRegularFile, readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { workspaceManifestFiles } from '../consumer-install-roots.ts';
import { updateManifestDependencySpec } from '../consumer-update/manifest-edit.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { compareSemanticVersions } from '../semantic-version.ts';
import { parseRangeForm, rangeFloor } from './range-form.ts';
import type { UnmanagedSection } from './unmanaged-fields.ts';

const MAX_MANIFEST_BYTES = 1_048_576;

export type UpgradeableDependencySection =
  'dependencies' | 'devDependencies' | 'optionalDependencies';

/** Dependency sections rewritten by `devkit deps upgrade`; `peerDependencies` is intentionally excluded. */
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
  /**
   * `upgraded`: the range is rewritten around a newer version. `refreshed`: the range already
   * admits the newer version and stays as written, while the lockfile moves to it. `pinned`: the
   * range a `.passport.json` pin declares. `tarball`: a `file:` archive moved to a newer signed
   * release tarball.
   */
  readonly kind: 'upgraded' | 'refreshed' | 'pinned' | 'tarball';
  /** The version the dependency is at (locked, else the floor of its range). */
  readonly current?: string;
  /** The version it moves to. */
  readonly target?: string;
  readonly reason?: string;
}

/** A dependency the plan leaves where it is, and why. */
export interface HeldDependencyReport {
  readonly relativeManifestPath: string;
  readonly section: UpgradeableDependencySection;
  readonly packageName: string;
  readonly spec: string;
  readonly current: string;
  readonly reason: string;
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
  /** A dependency section, or a field that decides versions and is not rewritten (`unmanaged-fields.ts`). */
  readonly section: UpgradeableDependencySection | UnmanagedSection;
  readonly packageName: string;
  readonly spec: string;
  readonly reason: string;
}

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

/**
 * Read the `package.json` of `installRoot` (the project root by default) plus every workspace
 * member it declares, naming each relative to `projectRoot`.
 */
export async function discoverProjectManifests(
  projectRoot: string,
  installRoot: string = projectRoot,
): Promise<{
  readonly manifests: ManifestDocument[];
  readonly hasWorkspaces: boolean;
}> {
  const project = path.resolve(projectRoot);
  const resolvedRoot = path.resolve(installRoot);
  const relativeToProject = (file: string) =>
    path.relative(project, file).replaceAll('\\', '/');
  const directoryOf = (file: string): string | null => {
    const directory = path.posix.dirname(relativeToProject(file));
    return directory === '.' ? null : directory;
  };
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
    relativePath: relativeToProject(rootManifestPath),
    workspaceRelDir: directoryOf(rootManifestPath),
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
    const memberRaw = await readBoundedRegularFile(memberPath, MAX_MANIFEST_BYTES);
    manifests.push(
      parseManifestDocument({
        absolutePath: memberPath,
        relativePath: relativeToProject(memberPath),
        workspaceRelDir: directoryOf(memberPath),
        rawText: memberRaw,
      }),
    );
  }
  return { manifests, hasWorkspaces };
}

/** Return the skipped protocol prefix (e.g. `workspace:`, `file:`, `local path`) when `spec` is not an npm registry version. */
export function skippedSpecProtocol(spec: string): string | null {
  const trimmed = spec.trim();
  for (const prefix of SKIPPED_SPEC_PREFIXES) {
    if (trimmed.startsWith(prefix)) return prefix;
  }
  if (trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('/')) {
    return 'local path';
  }
  return null;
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

/** Rewrite only targeted dependency specs inside `doc`, preserving surrounding formatting, indentation and trailing newline. */
export function renderUpdatedManifest(
  doc: ManifestDocument,
  updates: ReadonlyArray<{
    readonly section: UpgradeableDependencySection;
    readonly packageName: string;
    readonly to: string;
  }>,
): string {
  let text = doc.rawText;
  const expected: Record<string, unknown> = { ...doc.data };
  const sectionCopies = new Map<UpgradeableDependencySection, Record<string, string>>();
  for (const update of updates) {
    let copy = sectionCopies.get(update.section);
    if (copy === undefined) {
      const existing = readUpgradeableSection(doc, update.section);
      copy = existing === null ? {} : { ...existing };
      sectionCopies.set(update.section, copy);
      expected[update.section] = copy;
    }
    copy[update.packageName] = update.to;
    text = updateManifestDependencySpec({
      text,
      section: update.section,
      name: update.packageName,
      spec: update.to,
      expected,
    });
  }
  if (!doc.trailingNewline && text.endsWith('\n')) {
    return text.replace(/\r?\n$/u, '');
  }
  return text;
}

/** A plan that would write a version below the current one, refused before anything is written. */
export class DepsPlanRefusal extends Error {
  readonly code = 'deps-plan-downgrade';
  constructor(message: string) {
    super(`deps-plan-downgrade: ${message}`);
    this.name = 'DepsPlanRefusal';
  }
}

/**
 * The invariant every write is held to: an upgraded or refreshed dependency moves to a version
 * strictly above the current one, and a rewritten range admits nothing below the current version.
 */
export function assertPlanNeverDowngrades(
  changes: readonly PlannedDependencyChange[],
): void {
  for (const change of changes) {
    if (change.kind === 'pinned') continue;
    const where = `${change.relativeManifestPath} [${change.section}] ${change.packageName}`;
    if (change.current === undefined || change.target === undefined)
      throw new DepsPlanRefusal(`${where} has no current or target version`);
    if (compareSemanticVersions(change.target, change.current) <= 0)
      throw new DepsPlanRefusal(
        `${where} would move from ${change.current} to ${change.target}`,
      );
    if (change.kind === 'tarball') {
      if (!change.to.startsWith('file:') || change.to === change.from)
        throw new DepsPlanRefusal(`${where} would write "${change.to}"`);
      continue;
    }
    const range = change.to.startsWith('npm:')
      ? change.to.slice(change.to.indexOf('@', 'npm:@'.length) + 1)
      : change.to;
    const form = parseRangeForm(range);
    if (form === null) throw new DepsPlanRefusal(`${where} would write "${change.to}"`);
    if (
      compareSemanticVersions(rangeFloor(form), change.current) < 0 &&
      change.kind === 'upgraded'
    )
      throw new DepsPlanRefusal(
        `${where} would write "${change.to}", whose floor is below ${change.current}`,
      );
    if (!Bun.semver.satisfies(change.target, range))
      throw new DepsPlanRefusal(
        `${where} would write "${change.to}", which excludes ${change.target}`,
      );
  }
}
