import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from './bounded-file.ts';
import {
  BUN_LOCKFILE_MAX_BYTES,
  type BunLock,
  parseBunLockText,
} from './bun-lockfile.ts';
import { verifyDevTarballFileSri } from './consumer-dev-delivery.ts';
import {
  type ActiveConsumerDevDelivery,
  CONSUMER_PREVIEW_RECEIPT_REL,
} from './consumer-dev-delivery-spec.ts';
import { resolveConsumerInstallRoots } from './consumer-install-roots.ts';
import { isMissing } from './fs-presence.ts';
import {
  discoverNpmDevkitDeclarations,
  extractDevkitSpecs,
  formatInstallError,
  MANIFEST_MAX_BYTES,
  type NpmDevkitDiscovery,
  relativePosix,
  type ValidatedNpmPinEntry,
  validateDeclaredPins,
} from './installed-npm-declarations.ts';
import { InstalledReleaseRefusal } from './installed-release-refusal.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';

const SRI_INTEGRITY_PATTERN = /^sha(256|384|512)-[A-Za-z0-9+/]+=*$/;

const InstalledPackageIdentitySchema = z.object({
  name: z.string(),
  version: z.string(),
});

export interface NpmInstalledRelease {
  source: 'npm';
  version: string;
  integrity: string;
  packageFiles: string[];
  installRoots: string[];
  installedPaths: string[];
  /** Present only when a verified working-tree DevKit is active: a temporary delivery or a preview. */
  devDelivery?: {
    kind: ActiveConsumerDevDelivery['kind'];
    buildHash: string;
    backedUpVersion: string;
    tarballRelativePath: string;
  };
}

/** True for `stitchdevkit` or any nested copy (`pkg/stitchdevkit`, `@scope/pkg/stitchdevkit`), false for scoped `@other/stitchdevkit`. */
function isDevkitLockPackageKey(key: string): boolean {
  if (key === DEVKIT_PACKAGE_NAME) return true;
  if (!key.endsWith(`/${DEVKIT_PACKAGE_NAME}`)) return false;
  const segments = key.split('/');
  if (segments.length === 2 && segments[0]?.startsWith('@')) return false;
  const parentSegment = segments[segments.length - 2];
  return (
    parentSegment !== undefined && parentSegment !== '' && !parentSegment.startsWith('@')
  );
}

function isInsideDirectory(parentReal: string, candidateReal: string): boolean {
  const relative = path.relative(parentReal, candidateReal);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function parseBunLockfile(lockText: string, lockRelative: string): BunLock {
  const parsed = parseBunLockText(lockText);
  if (parsed.ok) return parsed.lock;
  throw new InstalledReleaseRefusal(
    'npm-lockfile-invalid',
    parsed.reason === 'syntax'
      ? `${lockRelative} is not valid JSONC (${parsed.errors} syntax error(s))`
      : `${lockRelative} is not a recognized Bun text lockfile`,
  );
}

async function verifyLockfileBinding(input: {
  root: string;
  version: string;
  absolutePackageFiles: readonly string[];
  declarationsByFile: ReadonlyMap<string, ValidatedNpmPinEntry>;
  devDelivery?: ActiveConsumerDevDelivery;
}): Promise<{ installRoots: string[]; integrity: string }> {
  let topology: Awaited<ReturnType<typeof resolveConsumerInstallRoots>>;
  try {
    topology = await resolveConsumerInstallRoots(input.root, input.absolutePackageFiles);
  } catch (cause) {
    throw new InstalledReleaseRefusal(
      'npm-manifest-unreadable',
      `Cannot resolve consumer install boundaries (${formatInstallError(cause)})`,
    );
  }

  const byBoundary = new Map<string, string[]>();
  for (const file of input.absolutePackageFiles) {
    const boundary = topology.packageRoots.get(file);
    if (!boundary) {
      throw new InstalledReleaseRefusal(
        'npm-manifest-unreadable',
        `Unresolved install boundary for ${relativePosix(input.root, file)}`,
      );
    }
    byBoundary.set(boundary, [...(byBoundary.get(boundary) ?? []), file]);
  }

  const npmIntegrities = new Set<string>();
  const devTarballIntegrities = new Set<string>();
  const verifiedTarballSriCache = new Map<string, boolean>();
  const expectedResolution = `${DEVKIT_PACKAGE_NAME}@${input.version}`;
  for (const [installRoot, files] of byBoundary) {
    const lockPath = path.join(installRoot, 'bun.lock');
    const lockRelative = relativePosix(input.root, lockPath);
    let lockText: string;
    try {
      lockText = await readBoundedRegularFile(lockPath, BUN_LOCKFILE_MAX_BYTES);
    } catch (cause) {
      if (isMissing(cause)) {
        throw new InstalledReleaseRefusal(
          'npm-lockfile-missing',
          `${lockRelative} is missing; run \`bun install\` to lock ${expectedResolution}`,
        );
      }
      throw new InstalledReleaseRefusal(
        'npm-lockfile-invalid',
        `${lockRelative} cannot be read (${formatInstallError(cause)})`,
      );
    }
    const lock = parseBunLockfile(lockText, lockRelative);
    const declaredWorkspaceKeys = new Set<string>();
    const expectedPackageKeys: Array<{
      workspaceKey: string;
      packageName?: string;
    }> = [];
    const boundaryDevTarballResolutions = new Map<string, string>();
    let boundaryHasNpmSpec = false;

    for (const file of files) {
      const workspaceKey = path
        .relative(installRoot, path.dirname(file))
        .replaceAll('\\', '/');
      declaredWorkspaceKeys.add(workspaceKey);
      const declared = input.declarationsByFile.get(file);
      const expectedSpec = declared?.declaredSpec ?? input.version;
      if (declared?.devTarball !== undefined) {
        boundaryDevTarballResolutions.set(
          declared.devTarball.expectedLockResolvedId,
          declared.devTarball.tarballAbsolutePath,
        );
      } else {
        boundaryHasNpmSpec = true;
      }
      const workspaceEntry = lock.workspaces[workspaceKey];
      if (!workspaceEntry) {
        throw new InstalledReleaseRefusal(
          'npm-lockfile-mismatch',
          `${lockRelative} does not declare workspace "${workspaceKey || '.'}" for ${relativePosix(input.root, file)}; run \`bun install\``,
        );
      }
      const lockedSpecs = extractDevkitSpecs(workspaceEntry);
      if (
        lockedSpecs.length !== 1 ||
        lockedSpecs[0]?.spec !== expectedSpec ||
        (declared !== undefined && lockedSpecs[0]?.section !== declared.section)
      ) {
        const actualText =
          lockedSpecs.map((item) => `${item.section}:${item.spec}`).join(', ') ||
          'absent';
        const expectedText = declared
          ? `${declared.section}:${expectedSpec}`
          : expectedSpec;
        throw new InstalledReleaseRefusal(
          'npm-lockfile-mismatch',
          `${lockRelative} locks ${DEVKIT_PACKAGE_NAME} for "${workspaceKey || '.'}" as ${actualText}, expected ${expectedText}; run \`bun install\``,
        );
      }
      const packageName = workspaceEntry.name ?? declared?.name;
      expectedPackageKeys.push({
        workspaceKey,
        ...(packageName !== undefined ? { packageName } : {}),
      });
    }

    for (const [workspaceKey, workspaceEntry] of Object.entries(lock.workspaces)) {
      if (declaredWorkspaceKeys.has(workspaceKey)) continue;
      const staleSpecs = extractDevkitSpecs(workspaceEntry);
      if (staleSpecs.length > 0) {
        throw new InstalledReleaseRefusal(
          'npm-lockfile-mismatch',
          `${lockRelative} still locks ${DEVKIT_PACKAGE_NAME} in workspace "${workspaceKey || '.'}", which no longer declares it; run \`bun install\``,
        );
      }
    }

    const packageEntries = Object.entries(lock.packages).filter(([key]) =>
      isDevkitLockPackageKey(key),
    );
    if (packageEntries.length === 0) {
      throw new InstalledReleaseRefusal(
        'npm-lockfile-mismatch',
        `${lockRelative} contains no resolved ${DEVKIT_PACKAGE_NAME} package entry; run \`bun install\``,
      );
    }
    for (const { workspaceKey, packageName } of expectedPackageKeys) {
      const byNameKey =
        packageName && workspaceKey !== ''
          ? `${packageName}/${DEVKIT_PACKAGE_NAME}`
          : undefined;
      const byPathKey =
        workspaceKey === '' ? undefined : `${workspaceKey}/${DEVKIT_PACKAGE_NAME}`;
      const hasResolvedEntry =
        lock.packages[DEVKIT_PACKAGE_NAME] !== undefined ||
        (byNameKey !== undefined && lock.packages[byNameKey] !== undefined) ||
        (byPathKey !== undefined && lock.packages[byPathKey] !== undefined);
      if (!hasResolvedEntry) {
        throw new InstalledReleaseRefusal(
          'npm-lockfile-mismatch',
          `${lockRelative} has no resolved ${DEVKIT_PACKAGE_NAME} entry for workspace "${workspaceKey || '.'}"`,
        );
      }
    }
    for (const [key, tuple] of packageEntries) {
      const resolvedId = tuple[0];
      const devTarballPath =
        typeof resolvedId === 'string'
          ? boundaryDevTarballResolutions.get(resolvedId)
          : undefined;
      if (devTarballPath !== undefined) {
        const info = tuple[1];
        const integrity = tuple[2];
        if (typeof info !== 'object' || info === null || Array.isArray(info)) {
          throw new InstalledReleaseRefusal(
            'npm-lockfile-invalid',
            `${lockRelative} entry "${key}" has an invalid dev-tarball metadata field`,
          );
        }
        if (typeof integrity !== 'string' || !SRI_INTEGRITY_PATTERN.test(integrity)) {
          throw new InstalledReleaseRefusal(
            'npm-lockfile-mismatch',
            `${lockRelative} entry "${key}" does not carry a valid SRI integrity hash for the dev-delivery tarball`,
          );
        }
        const cacheKey = `${devTarballPath}\0${integrity}`;
        if (!verifiedTarballSriCache.has(cacheKey)) {
          const check = await verifyDevTarballFileSri(devTarballPath, integrity);
          if (!check.ok) {
            throw new InstalledReleaseRefusal(
              'npm-lockfile-mismatch',
              `${lockRelative} entry "${key}" fails dev-delivery tarball integrity check: ${check.reason}`,
            );
          }
          verifiedTarballSriCache.set(cacheKey, true);
        }
        devTarballIntegrities.add(integrity);
        continue;
      }
      if (!boundaryHasNpmSpec || resolvedId !== expectedResolution) {
        throw new InstalledReleaseRefusal(
          'npm-lockfile-mismatch',
          `${lockRelative} resolves "${key}" to "${String(resolvedId ?? '')}", expected "${expectedResolution}"${archiveResolutionHint(resolvedId)}`,
        );
      }
      const registry = tuple[1];
      const integrity = tuple[3];
      if (typeof registry !== 'string') {
        throw new InstalledReleaseRefusal(
          'npm-lockfile-invalid',
          `${lockRelative} entry "${key}" has an invalid registry field`,
        );
      }
      if (typeof integrity !== 'string' || !SRI_INTEGRITY_PATTERN.test(integrity)) {
        throw new InstalledReleaseRefusal(
          'npm-lockfile-mismatch',
          `${lockRelative} entry "${key}" does not carry a valid npm SRI integrity hash`,
        );
      }
      npmIntegrities.add(integrity);
    }
  }

  if (input.devDelivery !== undefined) {
    if (devTarballIntegrities.size !== 1) {
      throw new InstalledReleaseRefusal(
        'npm-lockfile-mismatch',
        `Lockfiles disagree on the dev-delivery tarball integrity hash for ${expectedResolution}`,
      );
    }
    if (npmIntegrities.size > 1) {
      throw new InstalledReleaseRefusal(
        'npm-lockfile-mismatch',
        `Lockfiles disagree on the npm integrity hash for ${expectedResolution}`,
      );
    }
    const [devIntegrity] = devTarballIntegrities;
    if (!devIntegrity) {
      throw new InstalledReleaseRefusal(
        'npm-lockfile-mismatch',
        `No dev-delivery tarball integrity hash recorded for ${expectedResolution}`,
      );
    }
    return { installRoots: topology.roots, integrity: devIntegrity };
  }

  if (npmIntegrities.size !== 1) {
    throw new InstalledReleaseRefusal(
      'npm-lockfile-mismatch',
      `Lockfiles disagree on the npm integrity hash for ${expectedResolution}`,
    );
  }
  const [integrity] = npmIntegrities;
  if (!integrity) {
    throw new InstalledReleaseRefusal(
      'npm-lockfile-mismatch',
      `No npm integrity hash recorded for ${expectedResolution}`,
    );
  }
  return { installRoots: topology.roots, integrity };
}

async function resolveInstalledNpmModule(
  root: string,
  realRoot: string,
  packageFile: string,
): Promise<string> {
  let directory = path.dirname(packageFile);
  for (;;) {
    const candidate = path.join(directory, 'node_modules', DEVKIT_PACKAGE_NAME);
    let exists = false;
    try {
      await lstat(candidate);
      exists = true;
    } catch (cause) {
      if (!isMissing(cause)) {
        throw new InstalledReleaseRefusal(
          'npm-package-missing',
          `Cannot inspect ${relativePosix(root, candidate)} (${formatInstallError(cause)})`,
        );
      }
    }
    if (exists) {
      let resolved: string;
      try {
        resolved = await realpath(candidate);
      } catch (cause) {
        throw new InstalledReleaseRefusal(
          'npm-package-missing',
          `${relativePosix(root, candidate)} is broken (${formatInstallError(cause)}); run \`bun install\``,
        );
      }
      if (!isInsideDirectory(realRoot, resolved)) {
        throw new InstalledReleaseRefusal(
          'npm-installed-version-mismatch',
          `${relativePosix(root, candidate)} resolves outside the consumer root (${resolved}); reinstall from npm with \`bun install\``,
        );
      }
      return resolved;
    }
    if (directory === root) break;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new InstalledReleaseRefusal(
    'npm-package-missing',
    `${DEVKIT_PACKAGE_NAME} is not installed in node_modules for ${relativePosix(root, packageFile)}; run \`bun install\``,
  );
}

async function verifyInstalledNpmModules(input: {
  root: string;
  version: string;
  absolutePackageFiles: readonly string[];
}): Promise<string[]> {
  let realRoot: string;
  try {
    realRoot = await realpath(input.root);
  } catch (cause) {
    throw new InstalledReleaseRefusal(
      'npm-package-missing',
      `Cannot canonicalize consumer root ${input.root} (${formatInstallError(cause)})`,
    );
  }
  const installedPaths = new Set<string>();
  for (const file of input.absolutePackageFiles) {
    const installedRoot = await resolveInstalledNpmModule(input.root, realRoot, file);
    const manifestPath = path.join(installedRoot, 'package.json');
    let text: string;
    try {
      text = await readBoundedRegularFile(manifestPath, MANIFEST_MAX_BYTES);
    } catch (cause) {
      throw new InstalledReleaseRefusal(
        'npm-installed-version-mismatch',
        `Installed ${DEVKIT_PACKAGE_NAME} manifest cannot be read at ${manifestPath} (${formatInstallError(cause)})`,
      );
    }
    let identity: z.infer<typeof InstalledPackageIdentitySchema>;
    try {
      identity = InstalledPackageIdentitySchema.parse(JSON.parse(text));
    } catch (cause) {
      throw new InstalledReleaseRefusal(
        'npm-installed-version-mismatch',
        `Installed ${DEVKIT_PACKAGE_NAME} manifest at ${manifestPath} is invalid (${formatInstallError(cause)})`,
      );
    }
    if (identity.name !== DEVKIT_PACKAGE_NAME || identity.version !== input.version) {
      throw new InstalledReleaseRefusal(
        'npm-installed-version-mismatch',
        `Installed ${DEVKIT_PACKAGE_NAME} for ${relativePosix(input.root, file)} is ${identity.name}@${identity.version}, expected ${DEVKIT_PACKAGE_NAME}@${input.version}; run \`bun install\``,
      );
    }
    installedPaths.add(installedRoot);
  }
  return [...installedPaths].sort();
}

/**
 * An archive in the lockfile that no dev-delivery receipt names was put there by hand (an `overrides`
 * entry, a `file:` spec): nothing records which tree it was packed from, so no verifier can say the
 * bytes are a preview of anything. The refusal names the form that does carry that record.
 */
function archiveResolutionHint(resolvedId: unknown): string {
  if (typeof resolvedId !== 'string' || !/\.tgz$/.test(resolvedId)) return '';
  return `; an archive is admitted only as a DevKit preview, which records its tree and SHA-256 in ${CONSUMER_PREVIEW_RECEIPT_REL}: from the DevKit checkout run \`bun run dev:deliver --consumer <dir> --preview --confirm\` instead of pointing a manifest or \`overrides\` at the archive`;
}

/**
 * Verify an npm-installed `stitchdevkit` consumer without requiring `.devkit/dependencies.json`,
 * a local `.tgz` archive or `/etc/stitchdevkit/origin-profile.json`.
 */
export async function verifyInstalledNpmRelease(
  rootInput: string,
  precomputed?: NpmDevkitDiscovery,
): Promise<NpmInstalledRelease> {
  const root = path.resolve(rootInput);
  const discovery = precomputed ?? (await discoverNpmDevkitDeclarations(root));
  if (discovery.status !== 'declared') {
    throw new InstalledReleaseRefusal(
      'receipt-layout',
      `Neither .devkit/dependencies.json nor an npm ${DEVKIT_PACKAGE_NAME} dependency is declared under ${root}`,
    );
  }
  const { version, packageFiles, absolutePackageFiles, declarationsByFile } =
    validateDeclaredPins(discovery.declarations, {
      ...(discovery.devDelivery === undefined
        ? {}
        : { devDelivery: discovery.devDelivery }),
      ...(discovery.boundaryDevDeliveries === undefined
        ? {}
        : { boundaryDevDeliveries: discovery.boundaryDevDeliveries }),
    });
  const { installRoots, integrity } = await verifyLockfileBinding({
    root,
    version,
    absolutePackageFiles,
    declarationsByFile,
    ...(discovery.devDelivery === undefined
      ? {}
      : { devDelivery: discovery.devDelivery }),
  });
  const installedPaths = await verifyInstalledNpmModules({
    root,
    version,
    absolutePackageFiles,
  });
  return {
    source: 'npm',
    version,
    integrity,
    packageFiles,
    installRoots,
    installedPaths,
    ...(discovery.devDelivery === undefined
      ? {}
      : {
          devDelivery: {
            kind: discovery.devDelivery.kind,
            buildHash: discovery.devDelivery.buildHash,
            backedUpVersion: discovery.devDelivery.backedUpVersion,
            tarballRelativePath: discovery.devDelivery.tarballRelativePath,
          },
        }),
  };
}
