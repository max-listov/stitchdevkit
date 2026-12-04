import path from 'node:path';
import { z } from 'zod';
import { lstatOrNull, readTextOrNull } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { comparePaths } from './paths.ts';
import {
  expandWorkspaceDirectories,
  extractWorkspacePatterns,
  isPlainObject,
} from './workspace.ts';

export const BatchLandAffectedWorkspaceReasonSchema = z.enum(['direct', 'dependent']);
export type BatchLandAffectedWorkspaceReason = z.infer<
  typeof BatchLandAffectedWorkspaceReasonSchema
>;

export const BatchLandAffectedWorkspaceSchema = z.strictObject({
  name: z.string().min(1).nullable(),
  directory: z.string(),
  hasTsconfig: z.boolean(),
  reasons: z.array(BatchLandAffectedWorkspaceReasonSchema).min(1),
});
export type BatchLandAffectedWorkspace = z.infer<typeof BatchLandAffectedWorkspaceSchema>;

export const BatchLandAffectedWorkspacesResultSchema = z.strictObject({
  rootHasTsconfig: z.boolean(),
  packages: z.array(BatchLandAffectedWorkspaceSchema),
});
export type BatchLandAffectedWorkspacesResult = z.infer<
  typeof BatchLandAffectedWorkspacesResultSchema
>;

interface DiscoveredWorkspaceNode {
  readonly name: string | null;
  readonly directory: string;
  readonly hasTsconfig: boolean;
  readonly dependencies: ReadonlySet<string>;
}

function collectDeclaredDependencyNames(manifest: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    const map = manifest[field];
    if (!isPlainObject(map)) continue;
    for (const dep of Object.keys(map)) {
      if (dep.length > 0) names.add(dep);
    }
  }
  return names;
}

async function hasRegularTsconfig(
  checkoutRoot: string,
  directory: string,
): Promise<boolean> {
  const target =
    directory.length === 0
      ? path.join(checkoutRoot, 'tsconfig.json')
      : path.join(checkoutRoot, ...directory.split('/'), 'tsconfig.json');
  const info = await lstatOrNull(target);
  return info !== null && !info.isSymbolicLink() && info.isFile();
}

function pathBelongsToDirectory(relativePath: string, directory: string): boolean {
  if (directory.length === 0) return true;
  return relativePath === directory || relativePath.startsWith(`${directory}/`);
}

/**
 * Determine which workspace packages (plus their transitive reverse dependents) are affected by
 * a list of checkout-relative changed paths, and whether each package (and the root) declares a
 * `tsconfig.json`.
 */
export async function resolveAffectedWorkspaces(input: {
  readonly checkoutRoot: string;
  readonly paths: readonly string[];
}): Promise<BatchLandAffectedWorkspacesResult> {
  const checkoutRoot = path.resolve(input.checkoutRoot);
  const rootHasTsconfig = await hasRegularTsconfig(checkoutRoot, '');
  const candidateDirs = new Set<string>(['']);

  const rootManifestText = await readTextOrNull(path.join(checkoutRoot, 'package.json'));
  if (rootManifestText !== null) {
    const parsedRoot = parseJsonOrNull(rootManifestText);
    if (isPlainObject(parsedRoot)) {
      await expandWorkspaceDirectories(
        checkoutRoot,
        extractWorkspacePatterns(parsedRoot),
        candidateDirs,
      );
    }
  }

  for (const rawPath of input.paths) {
    let dir = path.posix.dirname(rawPath);
    while (dir !== '.' && dir !== '') {
      candidateDirs.add(dir);
      const next = path.posix.dirname(dir);
      if (next === dir) break;
      dir = next;
    }
  }

  const nodesByDir = new Map<string, DiscoveredWorkspaceNode>();
  const dirByPackageName = new Map<string, string>();

  for (const directory of [...candidateDirs].sort(comparePaths)) {
    const manifestPath =
      directory.length === 0
        ? path.join(checkoutRoot, 'package.json')
        : path.join(checkoutRoot, ...directory.split('/'), 'package.json');
    const text = await readTextOrNull(manifestPath);
    if (text === null) continue;
    const parsed = parseJsonOrNull(text);
    if (!isPlainObject(parsed)) continue;
    const name =
      typeof parsed.name === 'string' && parsed.name.length > 0 ? parsed.name : null;
    const node: DiscoveredWorkspaceNode = {
      name,
      directory,
      hasTsconfig:
        directory.length === 0
          ? rootHasTsconfig
          : await hasRegularTsconfig(checkoutRoot, directory),
      dependencies: collectDeclaredDependencyNames(parsed),
    };
    nodesByDir.set(directory, node);
    if (name !== null && !dirByPackageName.has(name)) {
      dirByPackageName.set(name, directory);
    }
  }

  /* Deepest directory first so nested workspace packages claim files before the root package. */
  const orderedDirs = [...nodesByDir.keys()].sort((left, right) => {
    if (left.length !== right.length) return right.length - left.length;
    return comparePaths(left, right);
  });

  const reasonsByDir = new Map<string, Set<BatchLandAffectedWorkspaceReason>>();
  const queue: string[] = [];

  for (const relPath of input.paths) {
    const ownerDir = orderedDirs.find((dir) => pathBelongsToDirectory(relPath, dir));
    if (ownerDir === undefined) continue;
    let reasons = reasonsByDir.get(ownerDir);
    if (reasons === undefined) {
      reasons = new Set();
      reasonsByDir.set(ownerDir, reasons);
      queue.push(ownerDir);
    }
    reasons.add('direct');
  }

  /* Build reverse dependency adjacency list between discovered workspace packages. */
  const reverseDependents = new Map<string, Set<string>>();
  for (const node of nodesByDir.values()) {
    for (const depName of node.dependencies) {
      const targetDir = dirByPackageName.get(depName);
      if (targetDir === undefined || targetDir === node.directory) continue;
      let dependents = reverseDependents.get(targetDir);
      if (dependents === undefined) {
        dependents = new Set();
        reverseDependents.set(targetDir, dependents);
      }
      dependents.add(node.directory);
    }
  }

  const visited = new Set<string>(queue);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const dependentDir of reverseDependents.get(current) ?? []) {
      let reasons = reasonsByDir.get(dependentDir);
      if (reasons === undefined) {
        reasons = new Set();
        reasonsByDir.set(dependentDir, reasons);
      }
      reasons.add('dependent');
      if (!visited.has(dependentDir)) {
        visited.add(dependentDir);
        queue.push(dependentDir);
      }
    }
  }

  const packages: BatchLandAffectedWorkspace[] = [...reasonsByDir.keys()]
    .sort(comparePaths)
    .flatMap((dir) => {
      const node = nodesByDir.get(dir);
      const reasons = reasonsByDir.get(dir);
      if (node === undefined || reasons === undefined || reasons.size === 0) return [];
      const sortedReasons: BatchLandAffectedWorkspaceReason[] = [];
      if (reasons.has('direct')) sortedReasons.push('direct');
      if (reasons.has('dependent')) sortedReasons.push('dependent');
      return [
        {
          name: node.name,
          directory: node.directory,
          hasTsconfig: node.hasTsconfig,
          reasons: sortedReasons,
        },
      ];
    });

  return BatchLandAffectedWorkspacesResultSchema.parse({
    rootHasTsconfig,
    packages,
  });
}
