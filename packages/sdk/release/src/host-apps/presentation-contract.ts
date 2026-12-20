import { z } from 'zod';
import {
  MAX_PROJECT_PRESENTATION_ASSET_BYTES,
  ProjectPresentationAssetRefusalSchema,
  ProjectPresentationIconSchema,
  ProjectPresentationMediaTypeSchema,
} from '../../../quality/src/passport-presentation-schema.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

export const HOST_APPS_PRESENTATION_ASSET_READ = 'host-apps-presentation-asset-read';

export const HostAppPresentationAssetReadInputSchema = z.strictObject({
  sha256: Sha256HexSchema,
});

const AssetByteCountSchema = z
  .number()
  .int()
  .positive()
  .max(MAX_PROJECT_PRESENTATION_ASSET_BYTES);

/**
 * Why a release's face is not served: a picture refusal (including an external hard link), an
 * unreadable picture, or a release passport that could not be read or validated.
 */
const HostAppPresentationUnavailableReasonSchema = z.union([
  ProjectPresentationAssetRefusalSchema,
  z.literal('asset-unreadable'),
  z.literal('passport-unreadable'),
]);

const HostAppPresentationAssetSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    sha256: Sha256HexSchema,
    bytes: AssetByteCountSchema,
    mediaType: ProjectPresentationMediaTypeSchema,
  }),
  /**
   * Declared, and the node cannot serve it, by the reason the passport check gives, or
   * `asset-unreadable` when the release tree itself cannot be read.
   */
  z.strictObject({
    status: z.literal('unavailable'),
    reason: HostAppPresentationUnavailableReasonSchema,
  }),
]);
export type HostAppPresentationAsset = z.infer<typeof HostAppPresentationAssetSchema>;

/** The passport-declared face of the active release named by a deployment row. */
export const HostAppPresentationSchema = z.strictObject({
  icon: ProjectPresentationIconSchema.nullable(),
  asset: HostAppPresentationAssetSchema.nullable(),
});
export type HostAppPresentation = z.infer<typeof HostAppPresentationSchema>;

/** The bytes of one served picture, by the sum a row named. */
export const HostAppPresentationAssetReadSchema = z.discriminatedUnion('status', [
  z
    .strictObject({
      schema: z.literal('host-apps-presentation-asset/v1'),
      status: z.literal('resolved'),
      sha256: Sha256HexSchema,
      bytes: AssetByteCountSchema,
      mediaType: ProjectPresentationMediaTypeSchema,
      base64: z
        .base64()
        .min(1)
        .max(4 * Math.ceil(MAX_PROJECT_PRESENTATION_ASSET_BYTES / 3)),
    })
    .refine(
      ({ base64, bytes }) => {
        const padding = base64.endsWith('==') ? 2 : Number(base64.endsWith('='));
        return (base64.length / 4) * 3 - padding === bytes;
      },
      { path: ['base64'], error: 'Decoded asset length must match bytes' },
    ),
  /** No active release of this node declares a picture with that sum. */
  z.strictObject({
    schema: z.literal('host-apps-presentation-asset/v1'),
    status: z.literal('presentation-asset-unknown'),
    sha256: Sha256HexSchema,
  }),
  /** The release declared it, and the file is no longer one the node can serve. */
  z.strictObject({
    schema: z.literal('host-apps-presentation-asset/v1'),
    status: z.literal('presentation-asset-unavailable'),
    sha256: Sha256HexSchema,
    reason: HostAppPresentationUnavailableReasonSchema,
  }),
  /** The release declares it, and the bytes read now are not the bytes with that sum. */
  z.strictObject({
    schema: z.literal('host-apps-presentation-asset/v1'),
    status: z.literal('presentation-asset-digest-mismatch'),
    sha256: Sha256HexSchema,
    actualSha256: Sha256HexSchema,
  }),
]);
export type HostAppPresentationAssetRead = z.infer<
  typeof HostAppPresentationAssetReadSchema
>;
