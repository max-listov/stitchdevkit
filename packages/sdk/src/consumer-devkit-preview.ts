import path from 'node:path';
import {
  readBoundedRegularBytes,
  readBoundedRegularFile,
  readBoundedRegularFileOrNull,
} from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import {
  type ConsumerDevDeliveryInspection,
  extractDevkitManifestSpecs,
  parseConsumerDevTarballSpec,
} from './consumer-dev-delivery-spec.ts';
import { verifyInstalledDevModuleAtManifest } from './consumer-installed-devkit-module.ts';
import {
  discoverConsumerManifests,
  formatInstallError,
  MANIFEST_MAX_BYTES,
  relativePosix,
} from './consumer-manifest-discovery.ts';
import { assertConsumerPath, consumerPath, fileSpec } from './consumer-update/paths.ts';
import { PackageSectionsSchema } from './consumer-update/schemas.ts';
import { isMissing } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  canonicalPreviewArchiveRel,
  DEVKIT_PREVIEW_RECEIPT_REL,
  PACKAGE_PREVIEW_SCHEMA,
  PackagePreviewReceiptSchema,
  PREVIEW_SHORT_HASH_LENGTH,
} from './package-preview-contract.ts';

const RECEIPT_MAX_BYTES = 64 * 1024;
const TARBALL_MAX_BYTES = 256 * 1024 * 1024;

function invalid(reason: string): ConsumerDevDeliveryInspection {
  return { status: 'invalid', reason };
}

async function resolveDeclaringManifests(
  root: string,
  provided: readonly string[] | undefined,
): Promise<readonly string[]> {
  if (provided !== undefined) return provided;
  const discovered = await discoverConsumerManifests(root, { strict: true });
  const declaring: string[] = [];
  for (const entry of discovered.manifests) {
    if (entry.parsed === null) continue;
    if (extractDevkitManifestSpecs(entry.parsed).length > 0) declaring.push(entry.file);
  }
  return declaring;
}

/**
 * Whether `rootInput` carries an intact DevKit preview under `.devkit/previews/stitchdevkit.json`
 * (`package-preview/v1`). `inactive` only when the receipt is absent; otherwise receipt schema,
 * canonical archive path, symlink safety, SHA-256 digest, every declaring manifest's `fileSpec`,
 * and each declaring manifest's reachable `node_modules/stitchdevkit` installation are verified.
 */
export async function inspectConsumerDevkitPreview(
  rootInput: string,
  declaringManifestsInput?: readonly string[],
): Promise<ConsumerDevDeliveryInspection> {
  const root = path.resolve(rootInput);
  const receiptAbs = path.join(root, DEVKIT_PREVIEW_RECEIPT_REL);
  let receiptText: string | null;
  try {
    await assertConsumerPath(root, receiptAbs, DEVKIT_PREVIEW_RECEIPT_REL);
    receiptText = await readBoundedRegularFileOrNull(receiptAbs, RECEIPT_MAX_BYTES);
  } catch (cause) {
    return invalid(
      `${DEVKIT_PREVIEW_RECEIPT_REL} cannot be read (${formatInstallError(cause)})`,
    );
  }
  if (receiptText === null) return { status: 'inactive' };

  let rawReceipt: unknown;
  try {
    rawReceipt = JSON.parse(receiptText);
  } catch (cause) {
    return invalid(
      `${DEVKIT_PREVIEW_RECEIPT_REL} is not valid JSON (${formatInstallError(cause)})`,
    );
  }
  const parsed = PackagePreviewReceiptSchema.safeParse(rawReceipt);
  if (!parsed.success) {
    return invalid(
      `${DEVKIT_PREVIEW_RECEIPT_REL} fails ${PACKAGE_PREVIEW_SCHEMA} validation (${parsed.error.issues[0]?.message ?? 'invalid schema'})`,
    );
  }
  const receipt = parsed.data;
  if (receipt.name !== DEVKIT_PACKAGE_NAME) {
    return invalid(
      `${DEVKIT_PREVIEW_RECEIPT_REL} names ${receipt.name}, expected ${DEVKIT_PACKAGE_NAME}`,
    );
  }
  const expectedArchiveRel = canonicalPreviewArchiveRel(
    DEVKIT_PACKAGE_NAME,
    receipt.sha256,
  );
  if (receipt.archive !== expectedArchiveRel) {
    return invalid(
      `${DEVKIT_PREVIEW_RECEIPT_REL} archive "${receipt.archive}" is not canonical "${expectedArchiveRel}"`,
    );
  }
  const shortHash = receipt.sha256.slice(0, PREVIEW_SHORT_HASH_LENGTH);
  let tarballAbs: string;
  let bytes: Buffer;
  try {
    tarballAbs = consumerPath(root, receipt.archive, 'DevKit preview archive');
    await assertConsumerPath(root, tarballAbs, 'DevKit preview archive');
    bytes = await readBoundedRegularBytes(tarballAbs, TARBALL_MAX_BYTES);
  } catch (cause) {
    if (isMissing(cause)) {
      return invalid(`DevKit preview archive ${receipt.archive} is missing`);
    }
    return invalid(
      `DevKit preview archive ${receipt.archive} cannot be read (${formatInstallError(cause)})`,
    );
  }
  const digest = sha256Hex(bytes);
  if (digest !== receipt.sha256) {
    return invalid(
      `DevKit preview archive ${receipt.archive} has SHA-256 ${digest}, and ${DEVKIT_PREVIEW_RECEIPT_REL} names ${receipt.sha256}`,
    );
  }

  const rootManifest = path.join(root, 'package.json');
  try {
    await assertConsumerPath(root, rootManifest, 'package.json');
    const rootText = await readBoundedRegularFileOrNull(rootManifest, MANIFEST_MAX_BYTES);
    if (rootText !== null) PackageSectionsSchema.parse(JSON.parse(rootText));
  } catch (cause) {
    return invalid(
      `package.json cannot be read while ${DEVKIT_PREVIEW_RECEIPT_REL} is present (${formatInstallError(cause)})`,
    );
  }

  let declaringManifests: readonly string[];
  try {
    declaringManifests = await resolveDeclaringManifests(root, declaringManifestsInput);
  } catch (cause) {
    // tolerates: unreadable or escaping sibling manifest invalidates the preview instead of bypassing release checks.
    return invalid(
      `consumer manifest cannot be read while ${DEVKIT_PREVIEW_RECEIPT_REL} is present (${formatInstallError(cause)})`,
    );
  }
  if (declaringManifests.length === 0) {
    return invalid(
      `no manifest under ${root} declares ${DEVKIT_PACKAGE_NAME} while ${DEVKIT_PREVIEW_RECEIPT_REL} is present`,
    );
  }

  for (const manifestFile of [...new Set(declaringManifests)].sort()) {
    const relative = relativePosix(root, manifestFile);
    let specs: ReturnType<typeof extractDevkitManifestSpecs>;
    try {
      await assertConsumerPath(root, manifestFile, relative);
      specs = extractDevkitManifestSpecs(
        PackageSectionsSchema.parse(
          JSON.parse(await readBoundedRegularFile(manifestFile, MANIFEST_MAX_BYTES)),
        ),
      );
    } catch (cause) {
      return invalid(
        `${relative} cannot be read while ${DEVKIT_PREVIEW_RECEIPT_REL} is present (${formatInstallError(cause)})`,
      );
    }
    if (specs.length !== 1) {
      return invalid(
        `${relative} declares ${DEVKIT_PACKAGE_NAME} in ${specs.length} section(s) while ${DEVKIT_PREVIEW_RECEIPT_REL} is present`,
      );
    }
    const spec = specs[0]?.spec ?? '';
    const expected = fileSpec(manifestFile, tarballAbs);
    const tarball = parseConsumerDevTarballSpec({
      baseRoot: root,
      manifestFile,
      spec,
    });
    if (tarball === null || tarball.shortHash !== shortHash) {
      return invalid(
        `${relative} declares ${DEVKIT_PACKAGE_NAME} as "${spec}", and ${DEVKIT_PREVIEW_RECEIPT_REL} names "${expected}": preview again with \`devkit preview add <package-dir | archive.tgz> --confirm\``,
      );
    }
    const moduleError = await verifyInstalledDevModuleAtManifest({
      root,
      manifestFile,
      expectedVersion: receipt.version,
    });
    if (moduleError !== null) return invalid(moduleError);
  }

  return {
    status: 'active',
    devDelivery: {
      kind: 'preview',
      schema: receipt.schema,
      boundaryRoot: root,
      buildHash: receipt.sha256,
      shortHash,
      version: receipt.version,
      backedUpVersion: receipt.npmVersion,
      tarballRelativePath: receipt.archive,
      tarballAbsolutePath: tarballAbs,
      installedAt: receipt.installedAt,
    },
  };
}
