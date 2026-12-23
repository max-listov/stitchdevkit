import { createPublicKey, verify } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PRODUCT_RELEASE_FILES,
  type ProductDescription,
  ProductDescriptionSchema,
  type ProductReleaseManifest,
  ProductReleaseManifestSchema,
  parseProductReleaseSums,
  splitProductReleaseSignatures,
} from 'stitchkit/products';
import { z } from 'zod';
import { fileSha256OrNull } from '../../../src/file-sha256.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { InstallableReleaseError } from './error.ts';

function refuse(
  code: 'installable-release-unverified' | 'installable-release-invalid',
  message: string,
): never {
  throw new InstallableReleaseError(code, message);
}

async function read(folder: string, name: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(path.join(folder, name)));
  } catch (cause) {
    throw new InstallableReleaseError(
      'installable-release-file-missing',
      `${name} cannot be read in ${folder}`,
      { cause },
    );
  }
}

function parsed<T>(what: string, parse: () => T): T {
  try {
    return parse();
  } catch (cause) {
    throw new InstallableReleaseError(
      'installable-release-invalid',
      `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

/** Ids of the keys of the product the release is signed with; a signature of nobody is refused. */
function signers(
  product: ProductDescription,
  sums: Uint8Array,
  signature: Uint8Array,
): readonly string[] {
  const signatures = parsed(PRODUCT_RELEASE_FILES.signature, () =>
    splitProductReleaseSignatures(signature),
  );
  const keys = Object.entries(product.publicKeys).map(([keyId, pem]) => ({
    keyId,
    key: createPublicKey(pem),
  }));
  return signatures.map((one, index) => {
    const signer = keys.find(({ key }) => verify(null, sums, key, one));
    return (
      signer?.keyId ??
      refuse(
        'installable-release-unverified',
        `signature ${index + 1} of ${signatures.length} matches no key ${product.id} names`,
      )
    );
  });
}

export interface VerifyInstallableReleaseOptions {
  readonly folder: string;
  readonly product: ProductDescription;
  /** Accept a release without `SHA256SUMS.sig`; one that has it is verified all the same. */
  readonly unsigned?: boolean;
}

export interface VerifiedInstallableRelease {
  readonly manifest: ProductReleaseManifest;
  /** Ids of the keys whose signatures were checked; empty for an unsigned release. */
  readonly signedWith: readonly string[];
}

/**
 * Prove a folder is one release of the product: every signature is by a key the product names,
 * every file is listed and is the one that was sealed, and the manifest describes exactly them.
 * Stricter than a consumer, which is content with one signature it knows: this is the publisher's
 * last look.
 */
export async function verifyInstallableRelease(
  options: VerifyInstallableReleaseOptions,
): Promise<VerifiedInstallableRelease> {
  const folder = path.resolve(options.folder);
  const product = ProductDescriptionSchema.parse(options.product);
  const names = (await readdir(folder)).sort();
  const sumsBytes = await read(folder, PRODUCT_RELEASE_FILES.sums);
  const signed = names.includes(PRODUCT_RELEASE_FILES.signature);
  if (!signed && options.unsigned !== true)
    refuse('installable-release-unverified', `the release in ${folder} is not signed`);
  const signedWith = signed
    ? signers(product, sumsBytes, await read(folder, PRODUCT_RELEASE_FILES.signature))
    : [];
  const sums = parsed(PRODUCT_RELEASE_FILES.sums, () =>
    parseProductReleaseSums(new TextDecoder('utf-8', { fatal: true }).decode(sumsBytes)),
  );
  for (const [name, expected] of sums) {
    const actual = await fileSha256OrNull(path.join(folder, name));
    if (actual === null)
      refuse(
        'installable-release-unverified',
        `${name} is listed and is not in ${folder}`,
      );
    if (actual !== expected)
      refuse('installable-release-unverified', `${name} is not the file that was sealed`);
  }
  const stray = names.find(
    (name) =>
      !sums.has(name) &&
      name !== PRODUCT_RELEASE_FILES.sums &&
      name !== PRODUCT_RELEASE_FILES.signature,
  );
  if (stray !== undefined)
    refuse(
      'installable-release-unverified',
      `${stray} is in ${folder} and is not listed`,
    );
  if (!sums.has(PRODUCT_RELEASE_FILES.manifest))
    refuse(
      'installable-release-invalid',
      `${PRODUCT_RELEASE_FILES.sums} does not list ${PRODUCT_RELEASE_FILES.manifest}`,
    );

  const manifest = ProductReleaseManifestSchema.safeParse(
    parseJsonOrNull(
      new TextDecoder().decode(await read(folder, PRODUCT_RELEASE_FILES.manifest)),
    ),
  );
  if (!manifest.success)
    return refuse('installable-release-invalid', z.prettifyError(manifest.error));
  const { assets, tool } = manifest.data;
  if (tool !== product.id)
    refuse(
      'installable-release-unverified',
      `the release is of ${tool}, not of ${product.id}`,
    );
  const astray = assets.find((asset) => sums.get(asset.name) !== asset.sha256);
  if (astray)
    refuse(
      'installable-release-invalid',
      `${PRODUCT_RELEASE_FILES.manifest} and ${PRODUCT_RELEASE_FILES.sums} disagree about ${astray.name}`,
    );
  if (assets.length + 1 !== sums.size)
    refuse(
      'installable-release-invalid',
      `${PRODUCT_RELEASE_FILES.manifest} does not describe every file of the release`,
    );
  return { manifest: manifest.data, signedWith };
}
