import { z } from 'zod';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';

/*
 * The passport's `presentation` section, in a module of its own so a reader that needs only the
 * face of a repository — a node showing the face of a release — takes these schemas without the
 * whole passport. The public entry is `stitchdevkit/quality/passport-schema`.
 */

/** A non-executable, consumer-resolved icon name such as `lucide:rocket`. */
export const ProjectPresentationIconSchema = z
  .string()
  .min(3)
  .max(97)
  .regex(/^[a-z][a-z0-9-]{0,31}:[a-z][a-z0-9-]{0,63}$/, {
    error:
      'must be a namespaced icon token such as lucide:rocket; executable values and bare consumer keys are not accepted',
  });

/** A portable image owned by the repository rather than an external URL. */
export const ProjectPresentationAssetSchema = RepositoryRelativePathSchema.refine(
  (value) => /\.(?:avif|jpe?g|png|svg|webp)$/.test(value),
  'must name a lowercase .avif, .jpg, .jpeg, .png, .svg or .webp asset',
);

/** Optional visual presentation; it never participates in product identity. */
export const ProjectPresentationSchema = z
  .strictObject({
    version: z.literal(1),
    icon: ProjectPresentationIconSchema.optional(),
    asset: ProjectPresentationAssetSchema.optional(),
  })
  .refine((value) => value.icon !== undefined || value.asset !== undefined, {
    error: 'must declare icon, asset, or both',
  });

export type ProjectPresentation = z.infer<typeof ProjectPresentationSchema>;

export const MAX_PROJECT_PRESENTATION_ASSET_BYTES = 256 * 1024;

/** Why a declared picture is refused. */
export const ProjectPresentationAssetRefusalSchema = z.enum([
  'asset-missing',
  'asset-outside-root',
  'asset-not-a-file',
  'asset-too-large',
  'asset-content-mismatch',
]);
export type ProjectPresentationAssetRefusal = z.infer<
  typeof ProjectPresentationAssetRefusalSchema
>;

/** The media types a `presentation.asset` is served as. */
export const ProjectPresentationMediaTypeSchema = z.enum([
  'image/avif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/webp',
]);
export type ProjectPresentationMediaType = z.infer<
  typeof ProjectPresentationMediaTypeSchema
>;
