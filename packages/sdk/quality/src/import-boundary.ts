import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { workspaceManifestFiles } from '../../src/consumer-install-roots.ts';
import { readTextOrNullSync } from '../../src/fs-presence.ts';
import { moduleSpecifiers, type SourceSpecifier } from '../../src/module-specifiers.ts';
import { packageNameOf } from '../../src/package-name.ts';
import { collectSourceFiles } from './semantic-policy.ts';
import { createTsconfigAliases, matchPattern } from './tsconfig-paths.ts';
import type { ImportBoundaryOptions } from './virtual-module-contract.ts';
import { declaredVirtualModules } from './virtual-module-provider.ts';

/**
 * The phantom-dependency guard: every bare import of a package must be
 * declared in the manifest of the boundary that imports it.
 *
 * A test once imported `next` from a boundary that never declared it; a local
 * install hoisted a usable copy, a fresh production install laid the tree out
 * differently, and the release died where the local run was green. Versions
 * are the lockfile's job — this checks declaration only, and it never edits
 * anything.
 */
export interface ImportBoundaryViolation {
  file: string;
  line: number;
  specifier: string;
  packageName: string;
  manifest: string;
}

/** Built-in virtual module scheme provided by the `astro` framework (`astro:content`, `astro:env/client`, …). */
const ASTRO_BUILTIN_SPECIFIER =
  /^astro:[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * The DefinitelyTyped name for a package: a type-only import of `react` is
 * satisfied by `@types/react`, and nothing about it survives to runtime.
 */
function typesPackageOf(packageName: string): string {
  if (!packageName.startsWith('@')) return `@types/${packageName}`;
  return `@types/${packageName.slice(1).replace('/', '__')}`;
}

interface Manifest {
  path: string;
  name: string | null;
  declared: Set<string>;
  /** The internal names its `imports` field declares (`#name`), with every target each may lead to. */
  imports: Array<{ pattern: string; targets: string[] }>;
  /** The manifest's own workspace globs; empty for a package manifest. */
  workspaces: string[];
}

/** Every target of one `imports` entry, whatever its conditions; `null` closes a name and is none. */
function importTargetsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(importTargetsOf);
}

function loadManifest(path: string): Manifest | null {
  const text = readTextOrNullSync(path);
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // tolerates: a manifest that is not JSON declares nothing, so every bare import it governs is reported undeclared, the stricter answer.
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const declared = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    const section = Reflect.get(parsed, field);
    if (typeof section !== 'object' || section === null) continue;
    for (const name of Object.keys(section)) declared.add(name);
  }
  const rawImports: unknown = Reflect.get(parsed, 'imports');
  const rawName = Reflect.get(parsed, 'name');
  const rawWorkspaces = Reflect.get(parsed, 'workspaces');
  return {
    path,
    name: typeof rawName === 'string' ? rawName : null,
    declared,
    imports:
      typeof rawImports === 'object' && rawImports !== null
        ? Object.entries(rawImports).map(([pattern, value]) => ({
            pattern,
            targets: importTargetsOf(value),
          }))
        : [],
    workspaces: Array.isArray(rawWorkspaces)
      ? rawWorkspaces.filter((entry): entry is string => typeof entry === 'string')
      : [],
  };
}

/**
 * The manifest chain a file answers to: its own package first, then every
 * ancestor up to (and including) the workspace root. A dependency hoisted to
 * the workspace root is installable by construction, so a root declaration
 * satisfies the boundary; a dependency declared nowhere in the chain is the
 * phantom this guard exists for.
 */
function manifestChain(file: string, cache: Map<string, Manifest | null>): Manifest[] {
  const chain: Manifest[] = [];
  let directory = dirname(resolve(file));
  while (true) {
    const candidate = join(directory, 'package.json');
    if (!cache.has(candidate)) cache.set(candidate, loadManifest(candidate));
    const manifest = cache.get(candidate) ?? null;
    if (manifest) chain.push(manifest);
    if (manifest && manifest.workspaces.length > 0) break;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return chain;
}

/**
 * The packages a `#name` stands for by the `imports` of the nearest manifest, which is the only one
 * Node reads: none for a file of the package itself, and `null` when that manifest has no such name.
 */
function importedPackages(manifest: Manifest, specifier: string): string[] | null {
  const match = matchPattern(manifest.imports, specifier);
  if (match === null || match.targets.length === 0) return null;
  return match.targets
    .map((target) => packageNameOf(target.replaceAll('*', match.capture)))
    .filter((name) => name !== null);
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < source.length; index++) {
    if (source[index] === '\n') line++;
  }
  return line;
}

export async function findImportBoundaryViolations(
  scanRoots: string[],
  options?: ImportBoundaryOptions,
): Promise<ImportBoundaryViolation[]> {
  const virtualModules =
    options === undefined
      ? new Map<string, string>()
      : await declaredVirtualModules(options);
  const violations: ImportBoundaryViolation[] = [];
  const manifests = new Map<string, Manifest | null>();
  const workspaceNames = new Set<string>();
  const aliases = createTsconfigAliases();
  const files = await collectSourceFiles(scanRoots);
  /*
   * Workspace-sibling imports are satisfied by the workspace, not a registry:
   * every package manifest declared by the workspace root contributes its
   * name, whether or not the scan touches its files.
   */
  for (const file of files) {
    for (const manifest of manifestChain(file, manifests)) {
      if (manifest.name) workspaceNames.add(manifest.name);
      if (manifest.workspaces.length === 0) continue;
      /*
       * The workspace globs are the project's own declaration; scanning one and
       * two levels deep was this package guessing a layout that the manifest
       * states exactly, and it was wrong for anything nested deeper.
       */
      for (const member of await workspaceManifestFiles(dirname(manifest.path))) {
        const sibling = loadManifest(member);
        if (sibling?.name) workspaceNames.add(sibling.name);
      }
    }
  }

  for (const file of files) {
    let source: string;
    let specifiers: SourceSpecifier[];
    try {
      source = readFileSync(file, 'utf8');
      specifiers = moduleSpecifiers(file, source);
    } catch (cause) {
      throw new Error(`Import boundary cannot read module syntax: ${file}`, { cause });
    }
    const chain = manifestChain(file, manifests);
    if (chain.length === 0) continue;
    for (const specifier of specifiers) {
      const packageName = packageNameOf(specifier.value);
      if (!packageName) continue;
      let undeclared = [packageName];
      if (specifier.value.startsWith('virtual:')) {
        if (virtualModules.get(specifier.value) === chain[0]?.path) continue;
      } else if (specifier.value.startsWith('astro:')) {
        const validAstroBuiltin = ASTRO_BUILTIN_SPECIFIER.test(specifier.value);
        if (
          validAstroBuiltin &&
          chain.some((manifest) => manifest.declared.has('astro'))
        ) {
          continue;
        }
        const owner = chain[0];
        if (!owner) continue;
        violations.push({
          file,
          line: lineOf(source, specifier.start),
          specifier: specifier.value,
          packageName: validAstroBuiltin ? 'astro' : packageName,
          manifest: owner.path,
        });
        continue;
      } else {
        if (workspaceNames.has(packageName)) continue;
        /*
         * A TypeScript alias is an internal file wearing a bare specifier. It is
         * asked before the manifest, and asked precisely: skipping everything
         * that starts with `@` would blind the guard to real scoped packages.
         */
        if (aliases.classify(file, specifier.value) !== 'not-alias') continue;
        const isDeclared = (name: string) => {
          const accepted = specifier.typeOnly ? [name, typesPackageOf(name)] : [name];
          return chain.some((manifest) =>
            accepted.some((entry) => manifest.declared.has(entry)),
          );
        };
        if (specifier.value.startsWith('#')) {
          const [nearest] = chain;
          const targets = nearest ? importedPackages(nearest, specifier.value) : null;
          undeclared =
            targets === null
              ? [specifier.value]
              : targets.filter((name) => !workspaceNames.has(name) && !isDeclared(name));
        } else if (isDeclared(packageName)) continue;
      }
      const owner = chain[0];
      if (!owner) continue;
      for (const name of undeclared)
        violations.push({
          file,
          line: lineOf(source, specifier.start),
          specifier: specifier.value,
          packageName: name,
          manifest: owner.path,
        });
    }
  }
  return violations;
}
