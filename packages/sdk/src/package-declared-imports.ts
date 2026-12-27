import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { moduleSpecifiers } from './module-specifiers.ts';
import { visitLibraryFiles } from './package-library-emit.ts';
import { forEachLibraryFile } from './package-library-files.ts';
import { packageNameOf } from './package-name.ts';
import type {
  PackageImportInventory,
  PackageSupplyMetadata,
} from './package-supply-contract.ts';

interface ImportedPackage {
  /** The first file that names the package, for the refusal that follows. */
  file: string;
  runtime: Set<string>;
}

/**
 * Every package an emitted module or declaration imports, with the specifiers the running
 * JavaScript uses. Declarations contribute the package name only: they are erased before
 * anything runs, but the consumer's compiler still resolves them from the installed tree.
 */
async function scanPackageImports(root: string): Promise<Map<string, ImportedPackage>> {
  const files: string[] = [];
  await visitLibraryFiles(root, async (file) => {
    if (file.endsWith('.d.ts') || /\.[cm]?js$/.test(file)) files.push(file);
  });
  files.sort();
  const perFile = new Map<
    string,
    readonly { name: string; value: string; declaration: boolean }[]
  >();
  await forEachLibraryFile(files, async (file) => {
    const declaration = file.endsWith('.d.ts');
    const imports: { name: string; value: string; declaration: boolean }[] = [];
    for (const { value } of moduleSpecifiers(file, await readFile(file, 'utf8'))) {
      const name = packageNameOf(value);
      if (name !== null) imports.push({ name, value, declaration });
    }
    perFile.set(file, imports);
  });
  const found = new Map<string, ImportedPackage>();
  for (const file of files) {
    for (const { name, value, declaration } of perFile.get(file) ?? []) {
      const entry = found.get(name) ?? {
        file: path.relative(root, file),
        runtime: new Set<string>(),
      };
      if (!declaration) entry.runtime.add(value);
      found.set(name, entry);
    }
  }
  return found;
}

/**
 * Every package the staged package imports is one it declares. The package manager installs
 * exactly the declared set, so an import that is only present in the author's tree runs where
 * the author's tree is and fails in a consumer. Bundled outputs are covered by the same rule:
 * what they leave external must be declared.
 *
 * The returned inventory is the runtime half of the scan; the installed checks resolve it
 * instead of scanning the installed tree again.
 */
export async function declaredPackageImports(
  staged: string,
  manifest: Pick<
    PackageSupplyMetadata,
    'dependencies' | 'optionalDependencies' | 'peerDependencies'
  >,
): Promise<PackageImportInventory> {
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ]);
  const imported = await scanPackageImports(staged);
  const undeclared = [...imported].filter(([name]) => !declared.has(name));
  if (undeclared.length > 0)
    throw new Error(
      `devkit-package-undeclared-import: ${undeclared
        .map(([name, { file }]) => `${name} (${file})`)
        .join(', ')}`,
    );
  return {
    schema: 'devkit-package-imports/v1',
    imports: Object.fromEntries(
      [...imported]
        .filter(([, { runtime }]) => runtime.size > 0)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, { runtime }]) => [name, [...runtime].sort()]),
    ),
  };
}
