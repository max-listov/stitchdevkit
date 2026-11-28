import { z } from 'zod';
import { CONSUMER_RECEIPT_PATH } from './accountability/schemas.ts';
import { metadataOutput } from './accountability/support.ts';
import { parseJsonOrNull } from './json-text.ts';
import { ReleaseOriginManifestSchema } from './release-origin-contract.ts';
import { DevKitSuiteManifestSchema } from './suite.ts';

/** A digest a project may pin, by what it digests, so a replacement can be named for it. */
interface ReleasePin {
  value: string;
  kind: 'sourceSha' | 'suiteDigest' | 'releaseDigest' | 'archive' | 'companion';
}

/** What replaces a pin when the release it named is replaced by `next`, or null when nothing does. */
export function pinReplacement(
  pin: ReleasePin,
  next: { sourceSha: string; suiteDigest: string; archiveSha256: string },
): string | null {
  switch (pin.kind) {
    case 'sourceSha':
      return next.sourceSha;
    case 'suiteDigest':
      return next.suiteDigest;
    case 'archive':
      return next.archiveSha256;
    default:
      return null;
  }
}

/**
 * The digests a committed receipt gives for the release it installs: the record's own, or the
 * suite manifest's of a receipt of the earlier layout, read from the commit.
 */
export async function committedReleasePins(
  root: string,
): Promise<{ releaseDigest: string | null; pins: ReleasePin[] } | null> {
  const receipt = await metadataOutput(
    ['git', 'show', `HEAD:${CONSUMER_RECEIPT_PATH}`],
    root,
  );
  if (receipt.exitCode !== 0) return null;
  const parsed = z
    .looseObject({
      schemaVersion: z.number(),
      release: z.unknown().optional(),
      suiteManifest: z.string().optional(),
    })
    .safeParse(parseJsonOrNull(receipt.output));
  if (!parsed.success) return null;
  if (parsed.data.schemaVersion === 6) {
    const record = ReleaseOriginManifestSchema.safeParse(parsed.data.release);
    if (!record.success) return null;
    return {
      releaseDigest: record.data.releaseDigest,
      pins: [
        { value: record.data.sourceSha, kind: 'sourceSha' },
        { value: record.data.suiteDigest, kind: 'suiteDigest' },
        { value: record.data.releaseDigest, kind: 'releaseDigest' },
        ...record.data.suiteAssets.map(
          (asset): ReleasePin => ({
            value: asset.sha256,
            kind: asset.name.endsWith('.tgz') ? 'archive' : 'companion',
          }),
        ),
      ],
    };
  }
  if (parsed.data.suiteManifest === undefined) return null;
  const suite = await metadataOutput(
    ['git', 'show', `HEAD:${parsed.data.suiteManifest}`],
    root,
  );
  const manifest = DevKitSuiteManifestSchema.safeParse(
    suite.exitCode === 0 ? parseJsonOrNull(suite.output) : null,
  );
  if (!manifest.success) return null;
  return {
    releaseDigest: null,
    pins: [
      { value: manifest.data.sourceSha, kind: 'sourceSha' },
      { value: manifest.data.suiteDigest, kind: 'suiteDigest' },
      ...manifest.data.packages.flatMap((entry): ReleasePin[] => [
        { value: entry.sha256, kind: 'archive' },
        { value: entry.manifestSha256, kind: 'companion' },
      ]),
    ],
  };
}
