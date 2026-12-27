import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { DEVKIT_PACKAGE_NAME } from '../../../src/package-identity.ts';
import { fetchBoundedWithRedirects } from '../node/update/source-github-releases-http.ts';

/** The public registry `bun install` reads when the consumer names no other. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';

/** Bound on the archive the updater downloads to compare with the signature. */
const ARCHIVE_MAX_BYTES = 512 * 1024 ** 2;

/** Bound on one version's registry document. */
const VERSION_DOCUMENT_MAX_BYTES = 1024 ** 2;

const TRANSFER_TIMEOUT_MS = 120_000;

/** One version's document, `<registry>/<name>/<version>`: the whole package document grows with every release. */
const VersionDocumentSchema = z.object({
  version: z.string(),
  dist: z.object({ tarball: z.url(), integrity: z.string().min(1) }),
});

/** The archive the signed release lists for the version being installed. */
export interface SignedNpmArchive {
  readonly version: string;
  readonly archiveName: string;
  readonly sha256: string;
}

/**
 * Prove that the archive the registry serves for `version` is the one the release signed, before
 * anything is installed, and return its `sha512-` integrity.
 *
 * The signature covered the version only: `SHA256SUMS` lists the GitHub Release archive, and the
 * archive npm served was checked against the registry's own integrity and the lockfile, so an
 * archive replaced in the registry installed with a valid signature in hand. Since 0.298.1 npm
 * serves the signed archive byte for byte; the updater downloads it, compares its SHA-256 with the
 * signed digest, and its SHA-512 with the integrity the registry declares — which is the one
 * `bun install` then writes to `bun.lock`, compared again after the install.
 */
export async function verifySignedNpmArchive(input: {
  signed: SignedNpmArchive;
  registry: string;
  signal?: AbortSignal;
}): Promise<string> {
  const deadline = AbortSignal.timeout(TRANSFER_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  const base = new URL(
    input.registry.endsWith('/') ? input.registry : `${input.registry}/`,
  );
  const allowLoopbackHttp = base.protocol === 'http:';
  const where = `${DEVKIT_PACKAGE_NAME}@${input.signed.version} from ${base.origin}`;
  const text = new TextDecoder().decode(
    await fetchBoundedWithRedirects({
      url: new URL(`${DEVKIT_PACKAGE_NAME}/${input.signed.version}`, base),
      maxBytes: VERSION_DOCUMENT_MAX_BYTES,
      allowLoopbackHttp,
      accept: 'application/json',
      signal,
    }),
  );
  let document: z.infer<typeof VersionDocumentSchema>;
  try {
    document = VersionDocumentSchema.parse(JSON.parse(text));
  } catch (cause) {
    throw new Error(
      `consumer-update-npm-registry-unreadable: ${where} is not a version document`,
      { cause },
    );
  }
  if (document.version !== input.signed.version)
    throw new Error(
      `consumer-update-npm-registry-unreadable: ${where} answered for version ${document.version}`,
    );
  const { dist } = document;
  const bytes = await fetchBoundedWithRedirects({
    url: new URL(dist.tarball),
    maxBytes: ARCHIVE_MAX_BYTES,
    allowLoopbackHttp,
    signal,
  });
  const sha256 = sha256Hex(bytes);
  if (sha256 !== input.signed.sha256)
    throw new Error(
      `consumer-update-npm-archive-not-signed: ${where} has sha256 ${sha256}, and the signed release lists ${input.signed.sha256} for ${input.signed.archiveName}; nothing was installed`,
    );
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (integrity !== dist.integrity)
    throw new Error(
      `consumer-update-npm-integrity-mismatch: ${where} declares ${dist.integrity}, and the archive it serves is ${integrity}; nothing was installed`,
    );
  return integrity;
}
