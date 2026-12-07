import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  readBoundedRegularFile,
  readBoundedRegularFileOrNull,
} from '../../src/bounded-file.ts';
import { workspaceManifestFiles } from '../../src/consumer-install-roots.ts';
import { lstatOrNull, orNullWhenAbsent, statOrNull } from '../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
import {
  type DependenciesPolicy,
  type DependencyPinKey,
  parseDependencyPinKey,
} from './passport-rules-schema.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

const MAX_MANIFEST_BYTES = 1_048_576;

const ManifestDependencySectionsSchema = z.looseObject({
  dependencies: z.record(z.string(), z.unknown()).optional(),
  devDependencies: z.record(z.string(), z.unknown()).optional(),
  optionalDependencies: z.record(z.string(), z.unknown()).optional(),
  peerDependencies: z.record(z.string(), z.unknown()).optional(),
});

export type PassportDependencyPinViolationCode =
  | 'invalid-pin-key'
  | 'missing-root-manifest'
  | 'invalid-manifest'
  | 'missing-workspace-directory'
  | 'missing-workspace-manifest'
  | 'workspace-path-escapes-root'
  | 'pinned-package-not-declared';

export interface PassportDependencyPinViolation {
  readonly code: PassportDependencyPinViolationCode;
  readonly path: string;
  readonly key: DependencyPinKey;
  readonly message: string;
}

function extractDeclaredPackages(rawText: string): Set<string> | null {
  const parsed = ManifestDependencySectionsSchema.safeParse(parseJsonOrNull(rawText));
  if (!parsed.success) return null;
  const declared = new Set<string>();
  for (const section of [
    parsed.data.dependencies,
    parsed.data.devDependencies,
    parsed.data.optionalDependencies,
    parsed.data.peerDependencies,
  ]) {
    if (section === undefined) continue;
    for (const name of Object.keys(section)) {
      declared.add(name);
    }
  }
  return declared;
}

function isInsideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

interface RepositoryDeclaredPackages {
  readonly status: 'ok' | 'missing-root' | 'invalid-root';
  readonly packages: ReadonlySet<string>;
}

async function loadRepositoryDeclaredPackages(
  resolvedRoot: string,
): Promise<RepositoryDeclaredPackages> {
  const rootManifestPath = path.join(resolvedRoot, 'package.json');
  const rootStat = await lstatOrNull(rootManifestPath);
  if (rootStat === null) {
    return { status: 'missing-root', packages: new Set() };
  }
  if (!rootStat.isFile()) {
    return { status: 'invalid-root', packages: new Set() };
  }
  const rootText = await readBoundedRegularFile(rootManifestPath, MAX_MANIFEST_BYTES);
  const rootPackages = extractDeclaredPackages(rootText);
  if (rootPackages === null) {
    return { status: 'invalid-root', packages: new Set() };
  }
  const allPackages = new Set(rootPackages);
  const memberFiles = await workspaceManifestFiles(resolvedRoot);
  for (const memberFile of memberFiles) {
    const memberStat = await lstatOrNull(memberFile);
    if (memberStat === null || !memberStat.isFile()) continue;
    const memberText = await readBoundedRegularFileOrNull(memberFile, MAX_MANIFEST_BYTES);
    if (memberText === null) continue;
    const memberPackages = extractDeclaredPackages(memberText);
    if (memberPackages === null) continue;
    for (const name of memberPackages) {
      allPackages.add(name);
    }
  }
  return { status: 'ok', packages: allPackages };
}

async function validateWorkspaceScopedPin(input: {
  readonly resolvedRoot: string;
  readonly realRoot: string;
  readonly key: DependencyPinKey;
  readonly workspace: string;
  readonly packageName: string;
}): Promise<PassportDependencyPinViolation | null> {
  const { resolvedRoot, realRoot, key, workspace, packageName } = input;
  const workspaceDir = path.resolve(resolvedRoot, workspace);
  if (!isInsideRoot(workspaceDir, resolvedRoot) || workspaceDir === resolvedRoot) {
    return {
      code: 'workspace-path-escapes-root',
      path: workspace,
      key,
      message: `rules.dependencies.pin["${key}"] workspace path "${workspace}" escapes repository root`,
    };
  }
  const realTarget = await orNullWhenAbsent(() => realpath(workspaceDir));
  if (realTarget === null) {
    return {
      code: 'missing-workspace-directory',
      path: workspace,
      key,
      message: `rules.dependencies.pin["${key}"] names workspace directory "${workspace}", which does not exist`,
    };
  }
  if (!isInsideRoot(realTarget, realRoot) || realTarget === realRoot) {
    return {
      code: 'workspace-path-escapes-root',
      path: workspace,
      key,
      message: `rules.dependencies.pin["${key}"] names workspace "${workspace}", which resolves outside the repository root`,
    };
  }
  const targetStat = await statOrNull(realTarget);
  if (targetStat === null || !targetStat.isDirectory()) {
    return {
      code: 'missing-workspace-directory',
      path: workspace,
      key,
      message: `rules.dependencies.pin["${key}"] names "${workspace}", which is not a directory`,
    };
  }

  const manifestRelative = `${workspace}/package.json`;
  const manifestPath = path.join(realTarget, 'package.json');
  const manifestStat = await lstatOrNull(manifestPath);
  if (manifestStat === null) {
    return {
      code: 'missing-workspace-manifest',
      path: manifestRelative,
      key,
      message: `rules.dependencies.pin["${key}"] names workspace "${workspace}", which has no package.json`,
    };
  }
  if (!manifestStat.isFile()) {
    return {
      code: 'missing-workspace-manifest',
      path: manifestRelative,
      key,
      message: `rules.dependencies.pin["${key}"]: "${manifestRelative}" is not a regular file`,
    };
  }
  const manifestText = await readBoundedRegularFile(manifestPath, MAX_MANIFEST_BYTES);
  const declared = extractDeclaredPackages(manifestText);
  if (declared === null) {
    return {
      code: 'invalid-manifest',
      path: manifestRelative,
      key,
      message: `rules.dependencies.pin["${key}"]: "${manifestRelative}" is not a valid package.json object`,
    };
  }
  if (!declared.has(packageName)) {
    return {
      code: 'pinned-package-not-declared',
      path: manifestRelative,
      key,
      message: `rules.dependencies.pin["${key}"] pins "${packageName}", which is not declared in ${manifestRelative}`,
    };
  }
  return null;
}

/**
 * Verify declared `rules.dependencies.pin` entries against the repository manifests on disk.
 *
 * Global pins (`<pkg>`) must appear in root or at least one workspace `package.json` across any of
 * the four dependency sections. Workspace-scoped pins (`<workspace-rel>:<pkg>`) must name an
 * existing in-root directory with a regular `package.json` that declares `<pkg>`.
 */
export async function validatePassportDependencyPins(
  root: string,
  rules: { readonly dependencies?: DependenciesPolicy } | undefined,
): Promise<PassportDependencyPinViolation[]> {
  const pins = rules?.dependencies?.pin;
  if (pins === undefined) return [];
  const keys = Object.keys(pins).sort();
  if (keys.length === 0) return [];

  const resolvedRoot = path.resolve(root);
  const realRoot = (await orNullWhenAbsent(() => realpath(resolvedRoot))) ?? resolvedRoot;
  const violations: PassportDependencyPinViolation[] = [];
  let repositoryPackages: RepositoryDeclaredPackages | null = null;

  for (const key of keys) {
    const parsedKey = parseDependencyPinKey(key);
    if (parsedKey === null) {
      violations.push({
        code: 'invalid-pin-key',
        path: PASSPORT_FILE,
        key,
        message: `rules.dependencies.pin["${key}"] is not a valid package or workspace-scoped pin key`,
      });
      continue;
    }
    if (parsedKey.workspace !== null) {
      const violation = await validateWorkspaceScopedPin({
        resolvedRoot,
        realRoot,
        key,
        workspace: parsedKey.workspace,
        packageName: parsedKey.packageName,
      });
      if (violation !== null) violations.push(violation);
      continue;
    }
    if (repositoryPackages === null) {
      repositoryPackages = await loadRepositoryDeclaredPackages(resolvedRoot);
    }
    if (repositoryPackages.status === 'missing-root') {
      violations.push({
        code: 'missing-root-manifest',
        path: 'package.json',
        key,
        message: `rules.dependencies.pin["${key}"] pins "${parsedKey.packageName}", but root package.json is absent`,
      });
      continue;
    }
    if (repositoryPackages.status === 'invalid-root') {
      violations.push({
        code: 'invalid-manifest',
        path: 'package.json',
        key,
        message: `rules.dependencies.pin["${key}"] cannot be checked because root package.json is not a valid regular JSON manifest`,
      });
      continue;
    }
    if (!repositoryPackages.packages.has(parsedKey.packageName)) {
      violations.push({
        code: 'pinned-package-not-declared',
        path: PASSPORT_FILE,
        key,
        message: `rules.dependencies.pin["${key}"] pins "${parsedKey.packageName}", which is not declared in root or any workspace package.json`,
      });
    }
  }
  return violations;
}
