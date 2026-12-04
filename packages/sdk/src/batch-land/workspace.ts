import path from 'node:path';
import { lstatOrNull, readDirentsOrEmpty, readTextOrNull } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { type BatchLandWarning, batchRelativePathProblem } from './contract.ts';
import { comparePaths } from './paths.ts';

const MAX_WORKSPACE_GLOB_DEPTH = 16;
const MAX_WORKSPACE_GLOB_DIRECTORIES = 2_000;

const CONDITION_PRIORITY: readonly string[] = [
  'bun',
  'import',
  'default',
  'node',
  'require',
  'types',
];

export interface WorkspacePackage {
  readonly name: string;
  readonly directory: string;
  readonly exportsField: unknown;
  readonly main: string | null;
  readonly module: string | null;
  readonly types: string | null;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripQueryAndHash(specifier: string): string {
  const queryIndex = specifier.indexOf('?');
  const hashIndex = specifier.indexOf('#');
  const cut =
    queryIndex === -1
      ? hashIndex
      : hashIndex === -1
        ? queryIndex
        : Math.min(queryIndex, hashIndex);
  return cut === -1 ? specifier : specifier.slice(0, cut);
}

function collectExportTargets(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, out);
    return;
  }
  if (!isPlainObject(value)) return;
  const visited = new Set<string>();
  for (const key of CONDITION_PRIORITY) {
    if (key in value) {
      visited.add(key);
      collectExportTargets(value[key], out);
    }
  }
  for (const [key, nested] of Object.entries(value)) {
    if (!visited.has(key)) collectExportTargets(nested, out);
  }
}

function matchExportsSubpath(exportsField: unknown, subpath: string): string[] {
  const targets: string[] = [];
  if (typeof exportsField === 'string') {
    if (subpath === '.') targets.push(exportsField);
    return targets;
  }
  if (!isPlainObject(exportsField)) return targets;
  const keys = Object.keys(exportsField);
  const isSubpathMap = keys.some((key) => key.startsWith('.'));
  if (!isSubpathMap) {
    if (subpath === '.') collectExportTargets(exportsField, targets);
    return targets;
  }
  if (subpath in exportsField) {
    collectExportTargets(exportsField[subpath], targets);
    return targets;
  }
  for (const key of keys) {
    const star = key.indexOf('*');
    if (star === -1 || key.indexOf('*', star + 1) !== -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      subpath.length >= prefix.length + suffix.length &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix)
    ) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
      const rawTargets: string[] = [];
      collectExportTargets(exportsField[key], rawTargets);
      for (const raw of rawTargets) targets.push(raw.replace('*', matched));
    }
  }
  return targets;
}

function splitPackageSpecifier(
  specifier: string,
): { readonly packageName: string; readonly subpath: string } | null {
  if (
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('node:')
  )
    return null;
  const segments = specifier.split('/');
  if (specifier.startsWith('@')) {
    const scope = segments[0];
    const pkg = segments[1];
    if (!scope || !pkg) return null;
    const rest = segments.slice(2);
    return {
      packageName: `${scope}/${pkg}`,
      subpath: rest.length === 0 ? '.' : `./${rest.join('/')}`,
    };
  }
  const pkg = segments[0];
  if (!pkg) return null;
  const rest = segments.slice(1);
  return {
    packageName: pkg,
    subpath: rest.length === 0 ? '.' : `./${rest.join('/')}`,
  };
}

export function extractWorkspacePatterns(manifest: Record<string, unknown>): string[] {
  const raw = manifest.workspaces;
  const list = Array.isArray(raw)
    ? raw
    : isPlainObject(raw) && Array.isArray(raw.packages)
      ? raw.packages
      : [];
  return list.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
}

interface WorkspaceWalkBudget {
  visitedDirs: number;
}

function isSkippedWorkspaceSegment(name: string): boolean {
  return name === 'node_modules' || name.toLowerCase() === '.git';
}

function matchSegmentGlob(pattern: string, candidate: string): boolean {
  if (pattern === '*') return true;
  const parts = pattern.split('*');
  let cursor = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? '';
    if (index === 0) {
      if (!candidate.startsWith(part)) return false;
      cursor = part.length;
    } else if (index === parts.length - 1) {
      if (!candidate.endsWith(part) || candidate.length - part.length < cursor) {
        return false;
      }
      cursor = candidate.length;
    } else {
      const found = candidate.indexOf(part, cursor);
      if (found === -1) return false;
      cursor = found + part.length;
    }
  }
  return true;
}

function normalizeGlobSegments(pattern: string): string[] | null {
  if (pattern.startsWith('/') || pattern.includes('\\') || pattern.includes('\0')) {
    return null;
  }
  const segments: string[] = [];
  for (const segment of pattern.split('/')) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      isSkippedWorkspaceSegment(segment)
    ) {
      return null;
    }
    if (segment === '**' && segments.at(-1) === '**') continue;
    segments.push(segment);
  }
  return segments.length > 0 ? segments : null;
}

async function walkWorkspacePattern(
  checkoutRoot: string,
  segments: readonly string[],
  segmentIndex: number,
  currentRel: string,
  depth: number,
  budget: WorkspaceWalkBudget,
  out: Set<string>,
): Promise<void> {
  if (segmentIndex >= segments.length) {
    if (currentRel.length > 0 && batchRelativePathProblem(currentRel) === null) {
      out.add(currentRel);
    }
    return;
  }
  if (
    depth >= MAX_WORKSPACE_GLOB_DEPTH ||
    budget.visitedDirs >= MAX_WORKSPACE_GLOB_DIRECTORIES
  ) {
    return;
  }
  const segment = segments[segmentIndex];
  if (segment === undefined) return;

  if (segment === '**') {
    await walkWorkspacePattern(
      checkoutRoot,
      segments,
      segmentIndex + 1,
      currentRel,
      depth,
      budget,
      out,
    );
    const absCurrent =
      currentRel.length === 0
        ? checkoutRoot
        : path.join(checkoutRoot, ...currentRel.split('/'));
    for (const entry of await readDirentsOrEmpty(absCurrent)) {
      if (budget.visitedDirs >= MAX_WORKSPACE_GLOB_DIRECTORIES) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (isSkippedWorkspaceSegment(entry.name)) continue;
      const nextRel =
        currentRel.length === 0 ? entry.name : `${currentRel}/${entry.name}`;
      if (batchRelativePathProblem(nextRel) !== null) continue;
      budget.visitedDirs += 1;
      await walkWorkspacePattern(
        checkoutRoot,
        segments,
        segmentIndex,
        nextRel,
        depth + 1,
        budget,
        out,
      );
    }
    return;
  }

  if (!segment.includes('*')) {
    const nextRel = currentRel.length === 0 ? segment : `${currentRel}/${segment}`;
    if (batchRelativePathProblem(nextRel) !== null) return;
    const info = await lstatOrNull(path.join(checkoutRoot, ...nextRel.split('/')));
    if (info === null || !info.isDirectory() || info.isSymbolicLink()) return;
    budget.visitedDirs += 1;
    await walkWorkspacePattern(
      checkoutRoot,
      segments,
      segmentIndex + 1,
      nextRel,
      depth + 1,
      budget,
      out,
    );
    return;
  }

  const absCurrent =
    currentRel.length === 0
      ? checkoutRoot
      : path.join(checkoutRoot, ...currentRel.split('/'));
  for (const entry of await readDirentsOrEmpty(absCurrent)) {
    if (budget.visitedDirs >= MAX_WORKSPACE_GLOB_DIRECTORIES) break;
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (isSkippedWorkspaceSegment(entry.name)) continue;
    if (!matchSegmentGlob(segment, entry.name)) continue;
    const nextRel = currentRel.length === 0 ? entry.name : `${currentRel}/${entry.name}`;
    if (batchRelativePathProblem(nextRel) !== null) continue;
    budget.visitedDirs += 1;
    await walkWorkspacePattern(
      checkoutRoot,
      segments,
      segmentIndex + 1,
      nextRel,
      depth + 1,
      budget,
      out,
    );
  }
}

export async function expandWorkspaceDirectories(
  checkoutRoot: string,
  patterns: readonly string[],
  out: Set<string>,
): Promise<void> {
  const budget: WorkspaceWalkBudget = { visitedDirs: 0 };
  for (const rawPattern of patterns) {
    const pattern = rawPattern.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
    if (pattern.startsWith('!') || pattern.length === 0) continue;
    if (!pattern.includes('*')) {
      if (batchRelativePathProblem(pattern) !== null) continue;
      out.add(pattern);
      continue;
    }
    const segments = normalizeGlobSegments(pattern);
    if (segments === null) continue;
    await walkWorkspacePattern(checkoutRoot, segments, 0, '', 0, budget, out);
  }
}

/** Discover workspace `package.json` manifests from batch ancestors and root `workspaces`. */
export async function loadWorkspacePackages(
  checkoutRoot: string,
  batchPaths: readonly string[],
  batchSet: ReadonlySet<string>,
  readSource: (relativePath: string) => Promise<string | null>,
  warnings: BatchLandWarning[],
): Promise<Map<string, WorkspacePackage>> {
  const candidateDirs = new Set<string>(['']);
  for (const relPath of batchPaths) {
    let dir = path.posix.dirname(relPath);
    while (dir !== '.' && dir !== '') {
      candidateDirs.add(dir);
      const next = path.posix.dirname(dir);
      if (next === dir) break;
      dir = next;
    }
  }

  const readManifestText = async (relManifest: string): Promise<string | null> => {
    if (batchSet.has(relManifest)) return await readSource(relManifest);
    return await readTextOrNull(path.join(checkoutRoot, ...relManifest.split('/')));
  };

  const rootText = await readManifestText('package.json');
  if (rootText !== null) {
    const rootParsed = parseJsonOrNull(rootText);
    if (isPlainObject(rootParsed)) {
      await expandWorkspaceDirectories(
        checkoutRoot,
        extractWorkspacePatterns(rootParsed),
        candidateDirs,
      );
    }
  }

  const packages = new Map<string, WorkspacePackage>();
  for (const dir of [...candidateDirs].sort(comparePaths)) {
    const relManifest = dir.length === 0 ? 'package.json' : `${dir}/package.json`;
    const text = await readManifestText(relManifest);
    if (text === null) continue;
    const parsed = parseJsonOrNull(text);
    if (!isPlainObject(parsed)) {
      warnings.push({
        code: 'workspace-manifest-unreadable',
        path: relManifest,
        detail: 'package.json could not be parsed as a JSON object',
      });
      continue;
    }
    const name =
      typeof parsed.name === 'string' && parsed.name.length > 0 ? parsed.name : null;
    if (name === null) continue;
    packages.set(name, {
      name,
      directory: dir,
      exportsField: parsed.exports,
      main: typeof parsed.main === 'string' ? parsed.main : null,
      module: typeof parsed.module === 'string' ? parsed.module : null,
      types: typeof parsed.types === 'string' ? parsed.types : null,
    });
  }
  return packages;
}

function workspaceCandidateBases(pkg: WorkspacePackage, subpath: string): string[] {
  const relativeTargets: string[] = [];
  if (pkg.exportsField !== undefined) {
    relativeTargets.push(...matchExportsSubpath(pkg.exportsField, subpath));
  } else if (subpath === '.') {
    if (pkg.main !== null) relativeTargets.push(pkg.main);
    if (pkg.module !== null) relativeTargets.push(pkg.module);
    if (pkg.types !== null) relativeTargets.push(pkg.types);
    relativeTargets.push('./src/index', './index');
  } else {
    relativeTargets.push(subpath);
  }
  return relativeTargets.map((target) =>
    pkg.directory.length === 0
      ? path.posix.normalize(target)
      : path.posix.normalize(path.posix.join(pkg.directory, target)),
  );
}

/** Resolve relative or monorepo workspace module specifiers into checkout-relative base paths. */
export function specifierCandidateBases(
  fromPath: string,
  rawSpecifier: string,
  workspacePackages: ReadonlyMap<string, WorkspacePackage>,
): string[] {
  const cleaned = stripQueryAndHash(rawSpecifier);
  if (cleaned.length === 0) return [];
  if (
    cleaned.startsWith('./') ||
    cleaned.startsWith('../') ||
    cleaned === '.' ||
    cleaned === '..'
  ) {
    const dir = path.posix.dirname(fromPath);
    return [path.posix.normalize(dir === '.' ? cleaned : path.posix.join(dir, cleaned))];
  }
  const split = splitPackageSpecifier(cleaned);
  if (split === null) return [];
  const pkg = workspacePackages.get(split.packageName);
  if (pkg === undefined) return [];
  return workspaceCandidateBases(pkg, split.subpath);
}
