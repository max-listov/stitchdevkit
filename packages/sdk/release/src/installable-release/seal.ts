import { createPrivateKey, createPublicKey, type KeyObject, sign } from 'node:crypto';
import { lstat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  PRODUCT_RELEASE_FILES,
  PRODUCT_RELEASE_SCHEMA,
  type ProductDescription,
  ProductDescriptionSchema,
  ProductReleaseAssetSchema,
  type ProductReleaseManifest,
  ProductReleaseManifestSchema,
  ProductRequirementSchema,
  ProductVersionSchema,
} from 'stitchkit/products';
import { z } from 'zod';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { OffsetInstantSchema } from '../../../src/wire-primitives.ts';
import { InstallableReleaseError } from './error.ts';
import {
  installerProgramName,
  type ProductInstallerDeclaration,
  readInstallerDeclaration,
  renderProductInstaller,
} from './installer.ts';
import { verifyInstallableRelease } from './verify.ts';

/** What the product says about its release; the files themselves say the rest. */
export const InstallableReleaseDeclarationSchema = z.strictObject({
  version: ProductVersionSchema,
  /** When the release was built; the moment of sealing when it is not said. */
  builtAt: OffsetInstantSchema.optional(),
  /** What has to be on the machine first, each at least in this version. */
  requires: z.array(ProductRequirementSchema).default([]),
  /** Every file of the folder. `install.sh` may be left out: it is `installer`, `any`, `any`. */
  assets: z
    .array(ProductReleaseAssetSchema.omit({ sha256: true, bytes: true }))
    .default([]),
  /**
   * Fields of the product's own, written into `manifest.json` beside those of the contract. A reader
   * of the contract passes over them; none may take a name the contract uses.
   */
  fields: z
    .record(z.string().min(1), z.json())
    .default({})
    .superRefine((fields, context) => {
      for (const name of Object.keys(fields))
        if (Object.hasOwn(ProductReleaseManifestSchema.shape, name))
          context.addIssue({
            code: 'custom',
            path: [name],
            message: `${name} is a field of the contract`,
          });
    }),
});
export type InstallableReleaseDeclaration = z.input<
  typeof InstallableReleaseDeclarationSchema
>;

const OWN_FILES: ReadonlySet<string> = new Set([
  PRODUCT_RELEASE_FILES.manifest,
  PRODUCT_RELEASE_FILES.sums,
  PRODUCT_RELEASE_FILES.signature,
]);

const INSTALLER_ASSET = {
  name: PRODUCT_RELEASE_FILES.installer,
  platform: 'any',
  arch: 'any',
  kind: 'installer',
};

function readPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    // tolerates: the reason of the parser may quote the key, so only the fact is said.
    throw new InstallableReleaseError(
      'installable-release-key-invalid',
      'a signing key is not a private key in PEM',
    );
  }
  if (key.asymmetricKeyType !== 'ed25519')
    throw new InstallableReleaseError(
      'installable-release-key-invalid',
      'a signing key is not Ed25519',
    );
  return key;
}

function publicBytes(key: KeyObject): string {
  return key.export({ type: 'spki', format: 'der' }).toString('base64');
}

interface SigningKey {
  readonly keyId: string;
  readonly key: KeyObject;
}

/**
 * One private key for every key that signs, in the order the product names them. All of them sign
 * unless the caller says which: a product names two while it changes its key, and a release signed
 * with one of those would be refused by half of its readers, so a missing one is never passed over.
 */
function signingKeys(
  product: ProductDescription,
  pems: readonly string[],
  signWith: readonly string[] | undefined,
): readonly SigningKey[] {
  const unknown = signWith?.find((keyId) => !Object.hasOwn(product.publicKeys, keyId));
  if (unknown !== undefined || signWith?.length === 0)
    throw new InstallableReleaseError(
      'installable-release-key-unknown',
      unknown === undefined
        ? 'signWith names no key; leave it out to sign with every key'
        : `${unknown} is to sign and is not a key ${product.id} names in publicKeys`,
    );
  const given = new Map(
    pems.map((pem) => {
      const key = readPrivateKey(pem);
      return [publicBytes(createPublicKey(key)), key];
    }),
  );
  const named = Object.entries(product.publicKeys).filter(
    ([keyId]) => signWith === undefined || signWith.includes(keyId),
  );
  if (named.length > 2)
    throw new InstallableReleaseError(
      'installable-release-key-invalid',
      `${named.length} keys of ${product.id} are to sign; a release carries one signature, or two while the key changes`,
    );
  const keys = named.map(([keyId, pem]) => {
    const bytes = publicBytes(createPublicKey(pem));
    const key = given.get(bytes);
    if (key === undefined)
      throw new InstallableReleaseError(
        'installable-release-key-missing',
        `the private key of ${keyId} was not given; a release is signed with every key ${product.id} names, unless signWith leaves a spare one out`,
      );
    given.delete(bytes);
    return { keyId, key };
  });
  if (given.size > 0)
    throw new InstallableReleaseError(
      'installable-release-key-unknown',
      signWith === undefined
        ? `a signing key is not one ${product.id} names in publicKeys`
        : `a signing key is not one of ${signWith.join(', ')}`,
    );
  return keys;
}

/** The files of the folder that are the release's own to describe; anything but a file is refused. */
async function releaseFiles(folder: string): Promise<readonly string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const strange = entries.find((entry) => !entry.isFile());
  if (strange)
    throw new InstallableReleaseError(
      'installable-release-file-unsafe',
      `${strange.name} is not a regular file; a release is a flat folder of files`,
    );
  return entries
    .map((entry) => entry.name)
    .filter((name) => !OWN_FILES.has(name))
    .sort();
}

/** The product's own fields of a sealed manifest, as a declaration takes them back. */
export function productFields(
  manifest: ProductReleaseManifest,
): InstallableReleaseDeclaration['fields'] {
  return z
    .record(z.string(), z.json())
    .parse(
      Object.fromEntries(
        Object.entries(manifest).filter(
          ([name]) => !Object.hasOwn(ProductReleaseManifestSchema.shape, name),
        ),
      ),
    );
}

/** Whose release it is: a product with an `install.sh` of its own, or one that declares the common one. */
type ReleaseOwner =
  | { readonly product: ProductDescription; readonly installer?: undefined }
  | {
      /**
       * What the product says about its installer. The seal writes `install.sh` into the folder and
       * lists the programs itself, so `release.assets` names only what else is there.
       */
      readonly installer: ProductInstallerDeclaration;
      readonly product?: undefined;
      /**
       * Seal the programs that are there. A release without a program of a declared system is
       * refused otherwise: only a build for one's own machines may lack one.
       */
      readonly partial?: boolean;
    };

export type SealInstallableReleaseOptions = ReleaseOwner & {
  /** The folder with the built files; the three files of the seal are written into it. */
  readonly folder: string;
  readonly release: InstallableReleaseDeclaration;
  /**
   * The private keys, PEM, one for every key that signs. Without any the release stays unsigned:
   * enough for a proof of the installer, never for a publication.
   */
  readonly privateKeys?: readonly string[];
  /**
   * Ids of the keys of `product.publicKeys` that sign this release; all of them when it is not said.
   * A key left out is a spare: readers know it already, and its private half stays where it is kept.
   */
  readonly signWith?: readonly string[];
};

export interface SealedInstallableRelease {
  readonly manifest: ProductReleaseManifest;
  /** Ids of the keys it is signed with, in the order of the signatures; empty when unsigned. */
  readonly signedWith: readonly string[];
}

/** Write the common `install.sh` and list the program of every declared system. */
async function commonInstaller(
  folder: string,
  declaration: ProductInstallerDeclaration,
  version: string,
  partial: boolean,
): Promise<z.output<typeof InstallableReleaseDeclarationSchema>['assets']> {
  const { product, systems, partsOf } = readInstallerDeclaration(declaration);
  const there = await releaseFiles(folder);
  const programs = systems.map((system) => {
    const [platform = '', arch = ''] = system.split('-');
    const parts = partsOf(system);
    const name = installerProgramName(parts, system, version);
    const kind = parts.entry === undefined ? 'program' : 'archive';
    return { asset: { name, platform, arch, kind } };
  });
  const absent = programs.filter(({ asset }) => !there.includes(asset.name));
  if (absent.length === programs.length || (absent.length > 0 && !partial))
    throw new InstallableReleaseError(
      'installable-release-incomplete',
      `${folder} lacks ${absent.map(({ asset }) => asset.name).join(', ')}; a release of ${product.id} has a program for every system it declares`,
    );
  await writeFileAtomic(
    path.join(folder, PRODUCT_RELEASE_FILES.installer),
    renderProductInstaller(declaration),
    { mode: 0o755 },
  );
  return programs
    .filter((program) => !absent.includes(program))
    .map(({ asset }) => asset);
}

/**
 * Turn a folder of built files into a release of the family's contract: `manifest.json`,
 * `SHA256SUMS` and `SHA256SUMS.sig`. The result is read back the way a consumer reads it before
 * the call returns.
 */
export async function sealInstallableRelease(
  options: SealInstallableReleaseOptions,
): Promise<SealedInstallableRelease> {
  const folder = path.resolve(options.folder);
  const product = ProductDescriptionSchema.parse(
    options.installer?.product ?? options.product,
  );
  const declared = InstallableReleaseDeclarationSchema.safeParse(options.release);
  if (!declared.success)
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      z.prettifyError(declared.error),
    );
  const pems = options.privateKeys ?? [];
  const keys = pems.length === 0 ? [] : signingKeys(product, pems, options.signWith);

  const assets = [
    ...(options.installer
      ? await commonInstaller(
          folder,
          options.installer,
          declared.data.version,
          options.partial === true,
        )
      : []),
    ...declared.data.assets,
  ];
  const files = await releaseFiles(folder);
  const listed = assets.some((asset) => asset.name === INSTALLER_ASSET.name)
    ? assets
    : [...assets, INSTALLER_ASSET];
  const missing = listed.find((asset) => !files.includes(asset.name));
  if (missing)
    throw new InstallableReleaseError(
      'installable-release-file-missing',
      `${missing.name} is declared and is not in ${folder}`,
    );
  const undeclared = files.find((name) => !listed.some((asset) => asset.name === name));
  if (undeclared !== undefined)
    throw new InstallableReleaseError(
      'installable-release-file-undeclared',
      `${undeclared} is in ${folder} and is not declared`,
    );

  const manifest = ProductReleaseManifestSchema.safeParse({
    ...declared.data.fields,
    schema: PRODUCT_RELEASE_SCHEMA,
    tool: product.id,
    version: declared.data.version,
    builtAt: declared.data.builtAt ?? new Date().toISOString(),
    requires: declared.data.requires,
    assets: await Promise.all(
      listed.map(async (asset) => {
        const file = path.join(folder, asset.name);
        return {
          ...asset,
          sha256: await fileSha256(file),
          bytes: (await lstat(file)).size,
        };
      }),
    ),
  });
  if (!manifest.success)
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      z.prettifyError(manifest.error),
    );

  const at = (name: string) => path.join(folder, name);
  /* The old seal goes first: a run that stops half way leaves a folder nobody takes for a release. */
  await rm(at(PRODUCT_RELEASE_FILES.signature), { force: true });
  await rm(at(PRODUCT_RELEASE_FILES.sums), { force: true });
  await writeFileAtomic(
    at(PRODUCT_RELEASE_FILES.manifest),
    `${JSON.stringify(manifest.data, null, 2)}\n`,
    { mode: 0o644 },
  );
  const digests = new Map(
    manifest.data.assets.map((asset) => [asset.name, asset.sha256]),
  );
  digests.set(
    PRODUCT_RELEASE_FILES.manifest,
    await fileSha256(at(PRODUCT_RELEASE_FILES.manifest)),
  );
  const sums = [...digests]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([name, sha256]) => `${sha256}  ${name}\n`)
    .join('');
  await writeFileAtomic(at(PRODUCT_RELEASE_FILES.sums), sums, { mode: 0o644 });
  if (keys.length > 0)
    await writeFileAtomic(
      at(PRODUCT_RELEASE_FILES.signature),
      Buffer.concat(keys.map(({ key }) => sign(null, Buffer.from(sums), key))),
      { mode: 0o644 },
    );
  await verifyInstallableRelease({ folder, product, unsigned: keys.length === 0 });
  return { manifest: manifest.data, signedWith: keys.map(({ keyId }) => keyId) };
}
