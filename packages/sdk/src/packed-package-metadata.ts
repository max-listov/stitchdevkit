import { z } from 'zod';
import type { RuntimeGraph } from './package-runtime-graph.ts';
import {
  CURRENT_PACKAGE_SUPPLY,
  PACKED_UPDATER_BIN,
  PackageSupplyMetadataSchema,
} from './package-supply-contract.ts';

const StringMapSchema = z.record(z.string(), z.string());

/** What the packer reads of the author's manifest; every other field travels unchanged. */
export const AuthorPackageSchema = PackageSupplyMetadataSchema.extend({
  version: z.string(),
  files: z.array(z.string()),
  exports: StringMapSchema,
  bin: StringMapSchema,
  entrypoints: StringMapSchema,
  devDependencies: StringMapSchema.optional(),
}).loose();
type AuthorPackage = z.infer<typeof AuthorPackageSchema>;

/**
 * The manifest an archive carries: the author's runtime fields, the supply marker, and entry
 * points that name the emitted files (`./x.ts` becomes `./x.js` with its declaration beside).
 */
export function packedPackageMetadata(
  author: AuthorPackage,
  extra: { runtimeGraph?: RuntimeGraph } = {},
) {
  const { devDependencies: _authorDependencies, ...runtime } = author;
  return {
    ...runtime,
    devkitSupply: CURRENT_PACKAGE_SUPPLY,
    ...(extra.runtimeGraph ? { devkitRuntimeGraph: extra.runtimeGraph } : {}),
    files: [...new Set([...author.files, 'types', 'lib'])],
    exports: Object.fromEntries(
      Object.entries(author.exports).map(([key, target]) => [
        key,
        target.endsWith('.ts')
          ? {
              types: `./types/${target.slice(2).replace(/\.ts$/, '.d.ts')}`,
              default: target.replace(/\.ts$/, '.js'),
            }
          : target,
      ]),
    ),
    /*
     * `devkit-update` is the entry an installed controller of the previous release looks the
     * target updater up by. It stays, pointing at the same bundled updater as `entrypoints.update`,
     * until no node runs that controller; the removal is its own task.
     */
    bin: Object.fromEntries(
      Object.entries(author.bin).map(([key, target]) => [
        key,
        key === 'devkit-update' ? PACKED_UPDATER_BIN : target.replace(/\.ts$/, '.js'),
      ]),
    ),
    entrypoints: Object.fromEntries(
      Object.entries(author.entrypoints).map(([key, target]) => [
        key,
        key === 'update' ? PACKED_UPDATER_BIN : target.replace(/\.ts$/, '.js'),
      ]),
    ),
  };
}
