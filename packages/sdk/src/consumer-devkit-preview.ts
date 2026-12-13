import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularFile, readBoundedRegularFileOrNull } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import {
  CONSUMER_DEV_SHORT_HASH_LENGTH,
  CONSUMER_PREVIEW_RECEIPT_REL,
  CONSUMER_PREVIEW_RECEIPT_SCHEMA,
  type ConsumerDevDeliveryInspection,
  ConsumerPreviewReceiptSchema,
  consumerDevTarballRelativePath,
  extractDevkitManifestSpecs,
  parseConsumerDevTarballSpec,
} from './consumer-dev-delivery-spec.ts';
import { verifyInstalledDevModuleAtBoundary } from './consumer-installed-devkit-module.ts';
import { PackageSectionsSchema } from './consumer-update/schemas.ts';
import { lstatOrNull } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';

const RECEIPT_MAX_BYTES = 64 * 1024;
const MANIFEST_MAX_BYTES = 1_048_576;
const TARBALL_MAX_BYTES = 256 * 1024 * 1024;

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function invalid(reason: string): ConsumerDevDeliveryInspection {
  return { status: 'invalid', reason };
}

/**
 * Whether the boundary `rootInput` releases with a DevKit preview: a committed archive of a DevKit
 * version not published yet, named by `.devkit/devkit-preview.json`.
 *
 * `inactive` only when the receipt is absent. With a receipt every invariant is held fail-closed:
 * the receipt's schema, the one `file:vendor/stitchdevkit/stitchdevkit-preview-<12hex>.tgz` spec of
 * the root manifest, an archive whose SHA-256 is the receipt's `buildHash` (the archive is committed,
 * so its bytes are the identity the release ships), and `node_modules/stitchdevkit` at that version.
 */
export async function inspectConsumerDevkitPreview(
  rootInput: string,
): Promise<ConsumerDevDeliveryInspection> {
  const root = path.resolve(rootInput);
  let receiptText: string | null;
  try {
    receiptText = await readBoundedRegularFileOrNull(
      path.join(root, CONSUMER_PREVIEW_RECEIPT_REL),
      RECEIPT_MAX_BYTES,
    );
  } catch (cause) {
    return invalid(
      `${CONSUMER_PREVIEW_RECEIPT_REL} cannot be read (${formatError(cause)})`,
    );
  }
  if (receiptText === null) return { status: 'inactive' };
  let rawReceipt: unknown;
  try {
    rawReceipt = JSON.parse(receiptText);
  } catch (cause) {
    return invalid(
      `${CONSUMER_PREVIEW_RECEIPT_REL} is not valid JSON (${formatError(cause)})`,
    );
  }
  const parsed = ConsumerPreviewReceiptSchema.safeParse(rawReceipt);
  if (!parsed.success)
    return invalid(
      `${CONSUMER_PREVIEW_RECEIPT_REL} fails ${CONSUMER_PREVIEW_RECEIPT_SCHEMA} validation (${parsed.error.issues[0]?.message ?? 'invalid schema'})`,
    );
  const receipt = parsed.data;

  const manifestFile = path.join(root, 'package.json');
  let specs: ReturnType<typeof extractDevkitManifestSpecs>;
  try {
    specs = extractDevkitManifestSpecs(
      PackageSectionsSchema.parse(
        JSON.parse(await readBoundedRegularFile(manifestFile, MANIFEST_MAX_BYTES)),
      ),
    );
  } catch (cause) {
    return invalid(
      `package.json cannot be read while ${CONSUMER_PREVIEW_RECEIPT_REL} is present (${formatError(cause)})`,
    );
  }
  const expected = `file:${consumerDevTarballRelativePath(receipt.buildHash, 'preview')}`;
  const spec = specs[0]?.spec ?? '';
  if (specs.length !== 1)
    return invalid(
      `package.json declares ${DEVKIT_PACKAGE_NAME} in ${specs.length} section(s) while ${CONSUMER_PREVIEW_RECEIPT_REL} is present`,
    );
  const tarball = parseConsumerDevTarballSpec({
    baseRoot: root,
    manifestFile,
    spec,
    kind: 'preview',
  });
  const shortHash = receipt.buildHash.slice(0, CONSUMER_DEV_SHORT_HASH_LENGTH);
  if (tarball === null || tarball.shortHash !== shortHash)
    return invalid(
      `package.json declares ${DEVKIT_PACKAGE_NAME} as "${spec}", and ${CONSUMER_PREVIEW_RECEIPT_REL} names the preview "${expected}": pin ${DEVKIT_PACKAGE_NAME} as "${expected}" in package.json (an \`overrides\` entry is not a preview), or install the preview again from the DevKit checkout with \`bun run dev:deliver --consumer <dir> --preview --confirm\``,
    );

  const stat = await lstatOrNull(tarball.tarballAbsolutePath);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile())
    return invalid(
      `DevKit preview archive ${tarball.tarballRelativePath} is missing or not a regular file`,
    );
  if (stat.size > TARBALL_MAX_BYTES)
    return invalid(
      `DevKit preview archive ${tarball.tarballRelativePath} exceeds size limit`,
    );
  const digest = sha256Hex(await readFile(tarball.tarballAbsolutePath));
  if (digest !== receipt.buildHash)
    return invalid(
      `DevKit preview archive ${tarball.tarballRelativePath} has SHA-256 ${digest}, and ${CONSUMER_PREVIEW_RECEIPT_REL} names ${receipt.buildHash}`,
    );

  const moduleError = await verifyInstalledDevModuleAtBoundary(root, receipt.version);
  if (moduleError !== null) return invalid(moduleError);

  return {
    status: 'active',
    devDelivery: {
      kind: 'preview',
      schema: receipt.schema,
      boundaryRoot: root,
      buildHash: receipt.buildHash,
      shortHash,
      version: receipt.version,
      backedUpVersion: receipt.npmVersion,
      tarballRelativePath: tarball.tarballRelativePath,
      tarballAbsolutePath: tarball.tarballAbsolutePath,
      installedAt: receipt.installedAt,
    },
  };
}
