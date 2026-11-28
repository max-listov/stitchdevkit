import { z } from 'zod';
import { SemanticVersionSchema } from './semantic-version.ts';

const StringMapSchema = z.record(z.string(), z.string());

/** The updater every current archive carries, built self-contained by the packer. */
export const PACKED_UPDATER_BIN = './lib/entrypoints/update.js';

/** The packages the emitted JavaScript imports, recorded by the packer for every installed check. */
export const PACKAGE_IMPORT_INVENTORY = 'lib/package-imports.json';

/** Archive-owned identity; version numbers do not classify current canary supply. */
const PackageSupplySchema = z.strictObject({
  schema: z.literal('devkit-package-supply/v1'),
  dependencies: z.literal('package-manager'),
  updater: z.literal('self-contained'),
});

export const CURRENT_PACKAGE_SUPPLY = PackageSupplySchema.parse({
  schema: 'devkit-package-supply/v1',
  dependencies: 'package-manager',
  updater: 'self-contained',
});

/**
 * The manifest fields the supply contract judges; every reader of an SDK manifest parses
 * through this shape. `bundledDependencies` is read only so the contract can refuse it.
 */
export const PackageSupplyMetadataSchema = z.object({
  devkitSupply: PackageSupplySchema.optional(),
  dependencies: StringMapSchema.optional(),
  optionalDependencies: StringMapSchema.optional(),
  bundledDependencies: z.array(z.string()).optional(),
  peerDependencies: StringMapSchema.optional(),
  peerDependenciesMeta: z
    .record(z.string(), z.object({ optional: z.boolean().optional() }))
    .optional(),
  bin: z.union([z.string(), StringMapSchema]).optional(),
  /** Programs inside the package that are not commands of a project: the updater and the node installers. */
  entrypoints: StringMapSchema.optional(),
});
export type PackageSupplyMetadata = z.infer<typeof PackageSupplyMetadataSchema>;

/** The imports of the emitted JavaScript, by the package each belongs to. */
export const PackageImportInventorySchema = z.strictObject({
  schema: z.literal('devkit-package-imports/v1'),
  imports: z.record(z.string(), z.array(z.string()).min(1)),
});
export type PackageImportInventory = z.infer<typeof PackageImportInventorySchema>;

/** Whether a manifest declares the current supply or neither. */
export function packageSupplyOf(
  metadata: PackageSupplyMetadata,
): 'current' | 'unclassified' {
  return metadata.devkitSupply ? 'current' : 'unclassified';
}

export function assertPackageManagerSupply(metadata: PackageSupplyMetadata): void {
  if (!metadata.devkitSupply) throw new Error('devkit-package-supply-missing');
  if (metadata.bundledDependencies?.length || metadata.peerDependencies?.stitchkit)
    throw new Error('devkit-package-supply-dependency-contract-invalid');
  for (const [name, pin] of Object.entries({
    ...metadata.dependencies,
    ...metadata.optionalDependencies,
  }))
    if (!SemanticVersionSchema.safeParse(pin).success)
      throw new Error(`devkit-package-supply-pin-not-exact: ${name}`);
  if (metadata.entrypoints?.update !== PACKED_UPDATER_BIN)
    throw new Error('devkit-package-supply-updater-not-self-contained');
}
