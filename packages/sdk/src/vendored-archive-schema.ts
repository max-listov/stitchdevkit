import path from 'node:path';
import { z } from 'zod';

const RelativeDirectorySchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) && !value.split(/[\\/]/).some((part) => part === '..'),
    { error: 'a directory inside the project' },
  );

const ChecksumSchema = z.discriminatedUnion('kind', [
  /** A `sha256sum` listing published beside the asset (`<digest>  <name>` per line). */
  z.strictObject({ kind: z.literal('sha256sums'), file: z.string().min(1) }),
  /** A JSON manifest named `<asset><suffix>` whose `sha256` is the asset's digest. */
  z.strictObject({ kind: z.literal('asset-manifest'), suffix: z.string().min(1) }),
]);

export const VendoredArchiveSchema = z.strictObject({
  /** What the project calls it in the report. */
  name: z.string().min(1),
  /** The directory that holds the archive, relative to the project root. */
  directory: RelativeDirectorySchema,
  /** The asset's file name with `{version}` where its version stands, e.g. `client-{version}.tgz`. */
  asset: z
    .string()
    .min(1)
    .refine((value) => value.split('{version}').length === 2 && !/[\\/]/.test(value), {
      error: 'one file name holding {version} once',
    }),
  source: z.strictObject({
    kind: z.literal('github-release'),
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    /** Optional release tag prefix (e.g. `client-v`) for multi-product repositories. */
    tagPrefix: z.string().min(1).optional(),
    checksum: ChecksumSchema,
  }),
  /**
   * Files of the same release kept beside the archive under a name of the project's own, such as a
   * service descriptor: taken with the archive and checked by the same sums.
   */
  companions: z
    .array(
      z.strictObject({
        asset: z.string().regex(/^[^\\/]+$/),
        file: z.string().regex(/^[^\\/]+$/),
      }),
    )
    .default([]),
});
