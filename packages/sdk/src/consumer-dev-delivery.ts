import { createHash } from 'node:crypto';
import path from 'node:path';
import { readBoundedRegularBytes } from './bounded-file.ts';
import {
  type ConsumerDevDeliveryContext,
  classifyForbiddenLocalDevSdkSpec,
  extractAllManifestDependencySpecs,
} from './consumer-dev-delivery-spec.ts';
import { inspectConsumerDevkitPreview } from './consumer-devkit-preview.ts';
import {
  type DiscoveredConsumerManifest,
  discoverConsumerManifests,
  formatInstallError,
  relativePosix,
} from './consumer-manifest-discovery.ts';
import { lstatOrNull } from './fs-presence.ts';
import { legacyCandidateDirs } from './legacy-consumer-forms.ts';
import { inspectLegacyConsumerForms } from './legacy-consumer-inspect.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { assertPackagePreviewsIntact } from './package-preview.ts';
import { DEVKIT_PREVIEW_RECEIPT_REL } from './package-preview-contract.ts';
import { strayCopiesOf } from './package-preview-pins.ts';

const TARBALL_MAX_BYTES = 256 * 1024 * 1024;
const SRI_ALGORITHM_RE = /^(sha256|sha384|sha512)-[A-Za-z0-9+/]+=*$/u;

/** Verify that a regular tarball file on disk matches the SRI hash recorded in `bun.lock`. */
export async function verifyDevTarballFileSri(
  tarballAbsolutePath: string,
  expectedSri: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const algMatch = SRI_ALGORITHM_RE.exec(expectedSri);
  const algorithm = algMatch?.[1];
  if (!algorithm) {
    return { ok: false, reason: `invalid SRI integrity "${expectedSri}"` };
  }
  let bytes: Buffer;
  try {
    bytes = await readBoundedRegularBytes(tarballAbsolutePath, TARBALL_MAX_BYTES);
  } catch (cause) {
    // tolerates: missing, symlinked, empty, oversized or unreadable preview tarball returns a structured failure.
    return {
      ok: false,
      reason: `preview tarball ${tarballAbsolutePath} cannot be read (${formatInstallError(cause)})`,
    };
  }
  const actual = `${algorithm}-${createHash(algorithm).update(bytes).digest('base64')}`;
  if (actual !== expectedSri) {
    return {
      ok: false,
      reason: `preview tarball integrity ${actual} does not match lockfile ${expectedSri}`,
    };
  }
  return { ok: true };
}

/**
 * Resolve active DevKit preview state across the consumer root, refusing nested
 * `.devkit/previews/stitchdevkit.json` receipts because a preview is declared once at the root.
 */
export async function resolveConsumerDevDeliveryContext(input: {
  readonly root: string;
  readonly manifestFiles: readonly string[];
}): Promise<ConsumerDevDeliveryContext> {
  const root = path.resolve(input.root);
  const rootInspection = await inspectConsumerDevkitPreview(root, input.manifestFiles);
  if (rootInspection.status === 'invalid') return rootInspection;

  const extraDirs = [
    ...new Set(
      input.manifestFiles
        .map((file) => path.dirname(path.resolve(file)))
        .filter((dir) => dir !== root),
    ),
  ].sort();

  for (const dir of extraDirs) {
    if ((await lstatOrNull(path.join(dir, DEVKIT_PREVIEW_RECEIPT_REL))) !== null) {
      return {
        status: 'invalid',
        reason: `${relativePosix(root, path.join(dir, DEVKIT_PREVIEW_RECEIPT_REL))} is present: a DevKit preview is declared once, at the consumer root, and every boundary points at its archive`,
      };
    }
  }

  if (rootInspection.status === 'inactive') return { status: 'inactive' };
  return { status: 'active', rootDevDelivery: rootInspection.devDelivery };
}

function refusalCodeForLegacyKind(
  kind: 'trial' | 'dev-delivery' | 'devkit-preview',
): string {
  if (kind === 'trial') return 'release-package-trial-refused';
  if (kind === 'dev-delivery') return 'release-dev-delivery-refused';
  return 'release-devkit-preview-invalid';
}

/**
 * Fail-closed guard for release checks, candidate preparation, bundling, and deployment.
 * Intact previews under `.devkit/previews/` (including `stitchdevkit`) are admitted. Any broken
 * DevKit preview, nested DevKit receipt, retired trial/dev-delivery/devkit-preview form, broken
 * family package preview, or forbidden local dev-SDK `file:` specifier is refused with its code
 * and migration command.
 */
export async function assertNoConsumerDevDeliveryForRelease(
  projectRootInput: string,
): Promise<void> {
  const root = path.resolve(projectRootInput);
  const previewDeclared =
    (await lstatOrNull(path.join(root, DEVKIT_PREVIEW_RECEIPT_REL))) !== null;
  if (previewDeclared) {
    const preview = await inspectConsumerDevkitPreview(root);
    if (preview.status !== 'active') {
      throw new Error(
        `release-devkit-preview-invalid: ${preview.status === 'invalid' ? preview.reason : `${DEVKIT_PREVIEW_RECEIPT_REL} does not describe the DevKit this checkout installs`}; preview it again with devkit preview add <package-dir | archive.tgz> --confirm, or switch to npm with devkit consumer-update .`,
      );
    }
    const stray = await strayCopiesOf(
      root,
      DEVKIT_PACKAGE_NAME,
      preview.devDelivery.tarballAbsolutePath,
    );
    if (stray.length > 0) {
      throw new Error(
        `release-devkit-preview-invalid: ${stray.join('; ')}; preview it again with devkit preview add <package-dir | archive.tgz> --confirm, or switch to npm with devkit consumer-update .`,
      );
    }
  }

  let manifests: DiscoveredConsumerManifest[];
  try {
    manifests = (await discoverConsumerManifests(root, { strict: true })).manifests;
  } catch (cause) {
    throw new Error(
      `release-dev-delivery-refused: consumer manifest cannot be read (${formatInstallError(cause)})`,
      { cause },
    );
  }
  for (const dir of legacyCandidateDirs(root, manifests)) {
    if (dir === root) continue;
    const nestedReceipt = path.join(dir, DEVKIT_PREVIEW_RECEIPT_REL);
    if ((await lstatOrNull(nestedReceipt)) !== null) {
      throw new Error(
        `release-devkit-preview-invalid: ${relativePosix(root, nestedReceipt)} is present: a DevKit preview is declared once at ${DEVKIT_PREVIEW_RECEIPT_REL}; preview from the consumer root with devkit preview add <package-dir | archive.tgz> --confirm`,
      );
    }
  }

  const legacyFindings = await inspectLegacyConsumerForms(root);
  const firstLegacy = legacyFindings[0];
  if (firstLegacy !== undefined) {
    throw new Error(
      `${refusalCodeForLegacyKind(firstLegacy.kind)}: ${firstLegacy.detail}; migrate with: ${firstLegacy.migrationCommand}`,
    );
  }

  await assertPackagePreviewsIntact(root, { skipNames: new Set([DEVKIT_PACKAGE_NAME]) });

  for (const manifest of manifests) {
    if (manifest.raw === null) continue;
    for (const { section, name, spec } of extractAllManifestDependencySpecs(
      manifest.raw,
    )) {
      const reason = classifyForbiddenLocalDevSdkSpec(spec);
      if (reason !== null) {
        throw new Error(
          `release-dev-delivery-refused: ${manifest.relative} declares "${name}" in ${section} as "${spec}" (${reason}); restore a published or vendored release version before running release checks, bundling, or deploying`,
        );
      }
    }
  }
}
