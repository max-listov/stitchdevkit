import path from 'node:path';
import { z } from 'zod';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { SemanticVersionSchema } from './semantic-version.ts';
import { GitShaSchema, Sha256HexSchema } from './wire-primitives.ts';

export const PACKAGE_PREVIEW_SCHEMA = 'package-preview/v1';
export const PACKAGE_PREVIEW_DIR_REL = '.devkit/previews';
export const VENDOR_DIR_REL = 'vendor';
export const PREVIEW_SHORT_HASH_LENGTH = 12;

/** Receipt path for a consumer's preview of `stitchdevkit` itself. */
export const DEVKIT_PREVIEW_RECEIPT_REL = `${PACKAGE_PREVIEW_DIR_REL}/${DEVKIT_PACKAGE_NAME}.json`;

/** Relative directory holding a consumer's preview archive of `stitchdevkit`. */
export const DEVKIT_PREVIEW_TARBALL_DIR_REL = `${VENDOR_DIR_REL}/${DEVKIT_PACKAGE_NAME}`;

export const PackagePreviewReceiptSchema = z.strictObject({
  schema: z.literal(PACKAGE_PREVIEW_SCHEMA),
  /** The npm name of the previewed package. */
  name: z.string().min(1),
  /** The version its tree declared when it was packed. */
  version: SemanticVersionSchema,
  /** The archive, relative to the consumer root. */
  archive: z.string().min(1),
  /** SHA-256 of the archive bytes, the identity of the preview. */
  sha256: Sha256HexSchema,
  /** The npm version the consumer pinned before the first preview, or null when it pinned none. */
  npmVersion: SemanticVersionSchema.nullable(),
  /**
   * The spec each declaring manifest held before the first preview, by path relative to the
   * consumer, which `retire` gives back without a version. Absent from a receipt without a full map.
   */
  declaredSpecs: z.record(z.string().min(1), z.string().min(1)).optional(),
  /**
   * Where the archive came from: the commit the package tree it was packed from stood on and whether
   * it carried changes beyond it, or `{ kind: 'archive' }` for an archive its owner handed over.
   */
  source: z.union([
    z.strictObject({ commit: GitShaSchema, dirty: z.boolean() }),
    z.strictObject({ kind: z.literal('archive') }),
  ]),
  installedAt: z.string().min(1),
});
export type PackagePreviewReceipt = z.infer<typeof PackagePreviewReceiptSchema>;

/** The file name a package's archive and receipt carry: `@scope/name` becomes `scope-name`. */
export function packagePreviewSlug(name: string): string {
  return name.replace(/^@/u, '').replaceAll('/', '-');
}

/** Canonical consumer-relative archive path for `name` with the given SHA-256 digest. */
export function canonicalPreviewArchiveRel(name: string, sha256: string): string {
  const slug = packagePreviewSlug(name);
  return `${VENDOR_DIR_REL}/${slug}/${slug}-preview-${sha256.slice(0, PREVIEW_SHORT_HASH_LENGTH)}.tgz`;
}

/** Absolute path of the preview receipt for `name` under `root`. */
export function receiptFile(root: string, name: string): string {
  return path.join(root, PACKAGE_PREVIEW_DIR_REL, `${packagePreviewSlug(name)}.json`);
}
