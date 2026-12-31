import path from 'node:path';
import { readBoundedRegularFile } from './bounded-file.ts';
import { INSTALLED_PACKAGE_FILE } from './file-snapshot.ts';
import {
  PACKAGE_IMPORT_INVENTORY,
  type PackageImportInventory,
  PackageImportInventorySchema,
  type PackageSupplyMetadata,
} from './package-supply-contract.ts';

const INVENTORY_MAX_BYTES = 1024 * 1024;

/**
 * The packages an installed or archived SDK imports, as the packer recorded them. Every
 * package named is declared by the manifest beside it, so a reader never resolves an import
 * the package manager was not told to install.
 */
export async function readPackageImportInventory(
  packageRoot: string,
  metadata: Pick<
    PackageSupplyMetadata,
    'dependencies' | 'optionalDependencies' | 'peerDependencies'
  >,
): Promise<PackageImportInventory> {
  let text: string;
  try {
    text = await readBoundedRegularFile(
      path.join(packageRoot, PACKAGE_IMPORT_INVENTORY),
      INVENTORY_MAX_BYTES,
      INSTALLED_PACKAGE_FILE,
    );
  } catch (cause) {
    throw new Error(
      `devkit-package-import-inventory-unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  const inventory = PackageImportInventorySchema.parse(JSON.parse(text));
  const declared = new Set([
    ...Object.keys(metadata.dependencies ?? {}),
    ...Object.keys(metadata.optionalDependencies ?? {}),
    ...Object.keys(metadata.peerDependencies ?? {}),
  ]);
  const undeclared = Object.keys(inventory.imports).filter((name) => !declared.has(name));
  if (undeclared.length > 0)
    throw new Error(
      `devkit-package-import-inventory-undeclared: ${undeclared.join(', ')}`,
    );
  return inventory;
}
