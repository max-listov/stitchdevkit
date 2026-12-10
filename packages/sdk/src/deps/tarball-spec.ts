import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { SignedTarballDependency } from '../../quality/src/passport-rules-schema.ts';
import { readBoundedRegularFile } from '../bounded-file.ts';
import { CodedError } from '../coded-error.ts';
import { parseEd25519PublicKeyPem } from '../ed25519-public-key.ts';
import { lstatOrNull, orNullWhenAbsent } from '../fs-presence.ts';
import { SemanticVersionSchema } from '../semantic-version.ts';
import { isStableSemanticVersion } from './stable-registry.ts';
import type { ManifestDocument } from './upgrade-plan.ts';

const PUBLIC_KEY_MAX_BYTES = 64 * 1024;

export type DepsTarballRefusalCode =
  | 'deps-tarball-public-key-invalid'
  | 'deps-tarball-path-traversal'
  | 'deps-tarball-spec-invalid'
  | 'deps-tarball-release-unavailable'
  | 'deps-tarball-signature-missing'
  | 'deps-tarball-signature-invalid'
  | 'deps-tarball-checksums-invalid'
  | 'deps-tarball-checksum-missing'
  | 'deps-tarball-checksum-mismatch'
  | 'deps-tarball-downgrade'
  | 'deps-tarball-target-conflict';

/** A fail-closed refusal during signed `file:` tarball planning, verification or apply. */
export class DepsTarballRefusal extends CodedError<DepsTarballRefusalCode> {
  constructor(
    code: DepsTarballRefusalCode,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(code, `${code}: ${detail}`, options);
    this.name = 'DepsTarballRefusal';
  }
}

/** A validated `file:` tarball spec with its resolved in-project paths and parsed version. */
export interface ParsedTarballSpec {
  readonly specPrefix: string;
  readonly fileName: string;
  readonly currentVersion: string;
  readonly archivePath: string;
  readonly archiveDir: string;
}

function isInsideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

/** Extract the SemVer version embedded in `fileName` according to `assetTemplate` (`prefix{version}suffix`). */
export function extractTarballAssetVersion(
  assetTemplate: string,
  fileName: string,
): string | null {
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    return null;
  }
  const [prefix, suffix] = assetTemplate.split('{version}');
  if (prefix === undefined || suffix === undefined) return null;
  if (!fileName.startsWith(prefix) || !fileName.endsWith(suffix)) return null;
  if (fileName.length <= prefix.length + suffix.length) return null;
  const version = fileName.slice(prefix.length, fileName.length - suffix.length);
  return SemanticVersionSchema.safeParse(version).success ? version : null;
}

/** Render a release asset filename for a validated stable SemVer version, refusing unsafe paths. */
export function renderTarballAssetName(assetTemplate: string, version: string): string {
  if (!isStableSemanticVersion(version)) {
    throw new DepsTarballRefusal(
      'deps-tarball-spec-invalid',
      `cannot render tarball asset name for non-stable version "${version}"`,
    );
  }
  const rendered = assetTemplate.replace('{version}', version);
  if (
    rendered.includes('/') ||
    rendered.includes('\\') ||
    rendered.includes('..') ||
    rendered.startsWith('.')
  ) {
    throw new DepsTarballRefusal(
      'deps-tarball-path-traversal',
      `rendered tarball asset name "${rendered}" is not a safe filename`,
    );
  }
  return rendered;
}

/** Resolve and validate the trusted Ed25519 SPKI public key PEM before any network request. */
export async function resolveTarballPublicKeyPem(input: {
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly packageName: string;
  readonly source: SignedTarballDependency;
}): Promise<string> {
  let pem: string;
  if (input.source.publicKeyFile !== undefined) {
    const keyPath = path.resolve(input.projectRoot, input.source.publicKeyFile);
    if (!isInsideRoot(keyPath, input.projectRoot) || keyPath === input.projectRoot) {
      throw new DepsTarballRefusal(
        'deps-tarball-path-traversal',
        `${input.packageName} publicKeyFile "${input.source.publicKeyFile}" escapes repository root`,
      );
    }
    const stat = await lstatOrNull(keyPath);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
      throw new DepsTarballRefusal(
        'deps-tarball-public-key-invalid',
        `${input.packageName} publicKeyFile "${input.source.publicKeyFile}" must be an existing regular file`,
      );
    }
    const realKeyPath = await orNullWhenAbsent(() => realpath(keyPath));
    if (
      realKeyPath === null ||
      !isInsideRoot(realKeyPath, input.realProjectRoot) ||
      realKeyPath === input.realProjectRoot
    ) {
      throw new DepsTarballRefusal(
        'deps-tarball-path-traversal',
        `${input.packageName} publicKeyFile "${input.source.publicKeyFile}" resolves outside repository root`,
      );
    }
    try {
      pem = await readBoundedRegularFile(realKeyPath, PUBLIC_KEY_MAX_BYTES);
    } catch (cause) {
      throw new DepsTarballRefusal(
        'deps-tarball-public-key-invalid',
        `${input.packageName} publicKeyFile "${input.source.publicKeyFile}" cannot be read`,
        { cause },
      );
    }
  } else {
    pem = input.source.publicKeyPem ?? '';
  }

  try {
    parseEd25519PublicKeyPem(pem);
  } catch (cause) {
    throw new DepsTarballRefusal(
      'deps-tarball-public-key-invalid',
      `${input.packageName} does not declare a valid Ed25519 SPKI public key PEM`,
      { cause },
    );
  }
  return pem;
}

/** Walk up from `directory` to the nearest existing ancestor and verify its realpath stays inside `realProjectRoot`. */
async function assertDirectoryConfinement(input: {
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly directory: string;
  readonly label: string;
}): Promise<void> {
  if (!isInsideRoot(input.directory, input.projectRoot)) {
    throw new DepsTarballRefusal(
      'deps-tarball-path-traversal',
      `${input.label} resolves outside the project root`,
    );
  }
  let probe = input.directory;
  for (;;) {
    const stat = await lstatOrNull(probe);
    if (stat !== null) {
      if (!stat.isDirectory() && !stat.isSymbolicLink()) {
        throw new DepsTarballRefusal(
          'deps-tarball-path-traversal',
          `${input.label} parent "${probe}" is not a directory`,
        );
      }
      const realProbe = await orNullWhenAbsent(() => realpath(probe));
      if (realProbe === null || !isInsideRoot(realProbe, input.realProjectRoot)) {
        throw new DepsTarballRefusal(
          'deps-tarball-path-traversal',
          `${input.label} resolves via symlink outside the project root`,
        );
      }
      return;
    }
    const parent = path.dirname(probe);
    if (parent === probe) {
      throw new DepsTarballRefusal(
        'deps-tarball-path-traversal',
        `${input.label} has no ancestor inside the project root`,
      );
    }
    probe = parent;
  }
}

/** Validate a `file:` tarball spec in a manifest against path traversal, symlinks and `source.asset`. */
export async function parseAndValidateTarballSpec(input: {
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly doc: ManifestDocument;
  readonly packageName: string;
  readonly spec: string;
  readonly source: SignedTarballDependency;
}): Promise<ParsedTarballSpec> {
  const trimmed = input.spec.trim();
  const label = `${input.doc.relativePath} ${input.packageName} ("${trimmed}")`;
  if (!trimmed.startsWith('file:')) {
    throw new DepsTarballRefusal(
      'deps-tarball-spec-invalid',
      `${label} must use a file: specifier`,
    );
  }
  const rawPath = trimmed.slice('file:'.length);
  if (
    rawPath.length === 0 ||
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    rawPath.includes('?') ||
    rawPath.includes('#') ||
    rawPath.startsWith('/') ||
    rawPath.startsWith('~') ||
    path.isAbsolute(rawPath)
  ) {
    throw new DepsTarballRefusal(
      'deps-tarball-path-traversal',
      `${label} must be a relative POSIX file: path inside the project root`,
    );
  }
  const lastSlash = rawPath.lastIndexOf('/');
  const specPrefix =
    lastSlash === -1 ? 'file:' : `file:${rawPath.slice(0, lastSlash + 1)}`;
  const fileName = lastSlash === -1 ? rawPath : rawPath.slice(lastSlash + 1);
  if (fileName.length === 0 || fileName === '.' || fileName === '..') {
    throw new DepsTarballRefusal(
      'deps-tarball-path-traversal',
      `${label} does not name a tarball filename`,
    );
  }

  const archivePath = path.resolve(path.dirname(input.doc.absolutePath), rawPath);
  const archiveDir = path.dirname(archivePath);
  await assertDirectoryConfinement({
    projectRoot: input.projectRoot,
    realProjectRoot: input.realProjectRoot,
    directory: archiveDir,
    label,
  });
  if (!isInsideRoot(archivePath, input.projectRoot)) {
    throw new DepsTarballRefusal(
      'deps-tarball-path-traversal',
      `${label} resolves outside the project root`,
    );
  }
  const existing = await lstatOrNull(archivePath);
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new DepsTarballRefusal(
      'deps-tarball-path-traversal',
      `${label} points to a symlink or non-regular file`,
    );
  }

  const currentVersion = extractTarballAssetVersion(input.source.asset, fileName);
  if (currentVersion === null) {
    throw new DepsTarballRefusal(
      'deps-tarball-spec-invalid',
      `${label} filename "${fileName}" does not match declared asset template "${input.source.asset}"`,
    );
  }
  return { specPrefix, fileName, currentVersion, archivePath, archiveDir };
}

/** Verify the destination archive path stays inside the project root and is not an existing symlink or directory. */
export async function assertSafeTarballTarget(input: {
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly targetPath: string;
  readonly label: string;
}): Promise<void> {
  await assertDirectoryConfinement({
    projectRoot: input.projectRoot,
    realProjectRoot: input.realProjectRoot,
    directory: path.dirname(input.targetPath),
    label: input.label,
  });
  if (!isInsideRoot(input.targetPath, input.projectRoot)) {
    throw new DepsTarballRefusal(
      'deps-tarball-path-traversal',
      `${input.label} target resolves outside the project root`,
    );
  }
  const existing = await lstatOrNull(input.targetPath);
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new DepsTarballRefusal(
      'deps-tarball-path-traversal',
      `${input.label} target "${input.targetPath}" is an existing symlink or non-regular file`,
    );
  }
}
