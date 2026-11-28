import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { workspaceManifestFiles } from '../../src/consumer-install-roots.ts';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { readPassport } from './passport.ts';
import { PASSPORT_FILE, type Passport } from './passport-schema.ts';

const RootWorkspacesSchema = z.looseObject({
  version: z.unknown().optional(),
  workspaces: z
    .union([
      z.array(z.string().min(1)),
      z.looseObject({ packages: z.array(z.string().min(1)) }),
    ])
    .optional(),
});

const WorkspacePackageManifestSchema = z.looseObject({
  version: z.unknown().optional(),
  private: z.unknown().optional(),
  publishConfig: z.unknown().optional(),
});

export interface WorkspaceVersionFinding {
  kind:
    | 'private-package-has-version'
    | 'package-version-is-not-the-product-version'
    | 'stale-allowlist-entry';
  file: string;
  packagePath: string;
  version?: string;
  detail: string;
}

export interface WorkspacePackageVersionRecord {
  path: string;
  manifestFile: string;
  private: boolean;
  version: string | null;
  status: 'clean' | 'product' | 'published' | 'allowlisted' | 'violation';
}

export interface WorkspaceVersionsReport {
  status: 'no-workspaces' | 'checked';
  packages: WorkspacePackageVersionRecord[];
  findings: WorkspaceVersionFinding[];
}

function declaredWorkspacePatterns(
  manifest: z.output<typeof RootWorkspacesSchema>,
): string[] {
  if (manifest.workspaces === undefined) return [];
  return Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : manifest.workspaces.packages;
}

/**
 * Whether `root` declares workspace packages (or fails to parse its root manifest, so the check
 * itself reports the refusal rather than silently skipping).
 */
export async function shouldCheckWorkspaceVersions(
  root: string,
  passport: Passport | null,
): Promise<boolean> {
  if (passport?.rules?.workspaceVersions !== undefined) return true;
  const raw = await readTextOrNull(path.join(root, 'package.json'));
  if (raw === null) return false;
  try {
    const parsed = RootWorkspacesSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return true;
    return declaredWorkspacePatterns(parsed.data).length > 0;
  } catch {
    // tolerates: malformed root manifest; returning true runs the full check so the syntax error is reported.
    return true;
  }
}

/**
 * Enforce one product version across a workspace repository. A workspace package may carry a
 * `"version"` only when it is:
 *
 * - the product itself: not private, and the version is the root's;
 * - published on its own (`publishConfig`), which is a release line the registry sees;
 * - declared under `rules.workspaceVersions.allow` in `.passport.json` with a reason.
 *
 * Anything else is refused: a private package's version is a second number nobody releases, and an
 * internal library that merely has `exports` is not a release line however it looks. The members
 * are the ones the root declares (`workspaceManifestFiles`, the package's one reading of
 * `workspaces`), wherever they live, `build` and `dist` included.
 */
export async function inspectWorkspaceVersions(input: {
  root: string;
  passport?: Passport | null;
}): Promise<WorkspaceVersionsReport> {
  const root = path.resolve(input.root);
  const passport =
    input.passport === undefined ? await readPassport(root) : input.passport;
  const allowEntries = passport?.rules?.workspaceVersions?.allow ?? [];
  const allowMap = new Map(allowEntries.map((entry) => [entry.path, entry.reason]));

  const rootRaw = await readTextOrNull(path.join(root, 'package.json'));
  if (rootRaw === null) {
    const findings: WorkspaceVersionFinding[] = allowEntries.map((entry) => ({
      kind: 'stale-allowlist-entry',
      file: PASSPORT_FILE,
      packagePath: entry.path,
      detail: `${PASSPORT_FILE}: rules.workspaceVersions.allow names ${entry.path}, but root package.json is absent`,
    }));
    return {
      status: findings.length > 0 ? 'checked' : 'no-workspaces',
      packages: [],
      findings,
    };
  }
  const parsedRoot = RootWorkspacesSchema.parse(JSON.parse(rootRaw));
  if (declaredWorkspacePatterns(parsedRoot).length === 0 && allowEntries.length === 0) {
    return { status: 'no-workspaces', packages: [], findings: [] };
  }
  const productVersion =
    typeof parsedRoot.version === 'string' ? parsedRoot.version : null;

  const directories = (await workspaceManifestFiles(root))
    .map((file) => path.relative(root, path.dirname(file)).replaceAll('\\', '/'))
    .filter((directory) => directory !== '');
  const workspaceSet = new Set(directories);
  const matchedAllow = new Set<string>();
  const packages: WorkspacePackageVersionRecord[] = [];
  const findings: WorkspaceVersionFinding[] = [];

  for (const directory of directories) {
    const manifestFile = `${directory}/package.json`;
    const raw = await readFile(path.join(root, manifestFile), 'utf8');
    const manifest = WorkspacePackageManifestSchema.parse(JSON.parse(raw));
    const isPrivate = manifest.private === true;
    const record = (
      version: string | null,
      status: WorkspacePackageVersionRecord['status'],
    ) =>
      packages.push({
        path: directory,
        manifestFile,
        private: isPrivate,
        version,
        status,
      });

    if (manifest.version === undefined) {
      record(null, 'clean');
      continue;
    }
    const version = String(manifest.version);
    if (allowMap.has(directory)) {
      matchedAllow.add(directory);
      record(version, 'allowlisted');
      continue;
    }
    if (isPrivate) {
      record(version, 'violation');
      findings.push({
        kind: 'private-package-has-version',
        file: manifestFile,
        packagePath: directory,
        version,
        detail: `${manifestFile}: private workspace package declares "version": ${JSON.stringify(manifest.version)}; remove "version" so the repository keeps a single product version, or declare ${directory} under rules.workspaceVersions.allow in ${PASSPORT_FILE} with a reason if it is an independent release line`,
      });
      continue;
    }
    if (productVersion !== null && version === productVersion) {
      record(version, 'product');
      continue;
    }
    if (manifest.publishConfig !== undefined) {
      record(version, 'published');
      continue;
    }
    record(version, 'violation');
    findings.push({
      kind: 'package-version-is-not-the-product-version',
      file: manifestFile,
      packagePath: directory,
      version,
      detail: `${manifestFile}: workspace package declares "version": ${JSON.stringify(manifest.version)}, which is not the product version ${productVersion === null ? '(the root package.json declares none)' : JSON.stringify(productVersion)}; mark an internal package "private": true and remove "version", give a package published on its own a publishConfig, or declare ${directory} under rules.workspaceVersions.allow in ${PASSPORT_FILE} with a reason`,
    });
  }

  for (const entry of allowEntries) {
    if (!workspaceSet.has(entry.path)) {
      findings.push({
        kind: 'stale-allowlist-entry',
        file: PASSPORT_FILE,
        packagePath: entry.path,
        detail: `${PASSPORT_FILE}: rules.workspaceVersions.allow names ${entry.path}, which matches no workspace package in package.json`,
      });
    } else if (!matchedAllow.has(entry.path)) {
      findings.push({
        kind: 'stale-allowlist-entry',
        file: PASSPORT_FILE,
        packagePath: entry.path,
        detail: `${PASSPORT_FILE}: rules.workspaceVersions.allow names ${entry.path}, whose package.json declares no "version"; remove the stale entry`,
      });
    }
  }

  return { status: 'checked', packages, findings };
}

export function describeWorkspaceVersionReport(
  report: WorkspaceVersionsReport,
): string[] {
  return report.findings.map((finding) => `✗ ${finding.detail}`);
}
