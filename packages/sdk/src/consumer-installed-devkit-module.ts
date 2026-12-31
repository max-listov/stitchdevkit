import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from './bounded-file.ts';
import { formatInstallError, relativePosix } from './consumer-manifest-discovery.ts';
import { INSTALLED_PACKAGE_FILE } from './file-snapshot.ts';
import { isMissing } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';

const MANIFEST_MAX_BYTES = 1_048_576;

const InstalledPackageIdentitySchema = z.object({
  name: z.string(),
  version: z.string(),
});

function isInsideDirectory(parentReal: string, candidateReal: string): boolean {
  const relative = path.relative(parentReal, candidateReal);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export type ResolvedInstalledDevkitModule =
  | { readonly ok: true; readonly resolved: string }
  | { readonly ok: false; readonly code: 'missing' | 'outside'; readonly reason: string };

/**
 * Walk upward from `path.dirname(manifestFile)` to `root` to locate `node_modules/stitchdevkit`,
 * supporting both hoisted and Bun isolated-linker workspace layouts while refusing any symlink
 * target that escapes `realRoot`.
 */
export async function resolveInstalledDevkitModuleUpwards(
  root: string,
  realRoot: string,
  manifestFile: string,
): Promise<ResolvedInstalledDevkitModule> {
  let directory = path.dirname(path.resolve(manifestFile));
  const resolvedRoot = path.resolve(root);
  for (;;) {
    const candidate = path.join(directory, 'node_modules', DEVKIT_PACKAGE_NAME);
    let exists = false;
    try {
      await lstat(candidate);
      exists = true;
    } catch (cause) {
      if (!isMissing(cause)) {
        return {
          ok: false,
          code: 'missing',
          reason: `Cannot inspect ${relativePosix(resolvedRoot, candidate)} (${formatInstallError(cause)})`,
        };
      }
    }
    if (exists) {
      let resolved: string;
      try {
        resolved = await realpath(candidate);
      } catch (cause) {
        return {
          ok: false,
          code: 'missing',
          reason: `${relativePosix(resolvedRoot, candidate)} is broken (${formatInstallError(cause)}); run \`bun install\``,
        };
      }
      if (!isInsideDirectory(realRoot, resolved)) {
        return {
          ok: false,
          code: 'outside',
          reason: `${relativePosix(resolvedRoot, candidate)} resolves outside the consumer root (${resolved}); reinstall with \`bun install\``,
        };
      }
      return { ok: true, resolved };
    }
    if (directory === resolvedRoot) break;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return {
    ok: false,
    code: 'missing',
    reason: `${DEVKIT_PACKAGE_NAME} is not installed in node_modules for ${relativePosix(resolvedRoot, manifestFile)}; run \`bun install\``,
  };
}

/**
 * Why the `stitchdevkit` installation reachable from `manifestFile` inside `root` does not match
 * the active DevKit preview of `expectedVersion`, or `null` when it does.
 */
export async function verifyInstalledDevModuleAtManifest(input: {
  readonly root: string;
  readonly manifestFile: string;
  readonly expectedVersion: string;
}): Promise<string | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(input.root);
  } catch (cause) {
    return `cannot canonicalize consumer root ${input.root} (${formatInstallError(cause)})`;
  }
  const located = await resolveInstalledDevkitModuleUpwards(
    input.root,
    realRoot,
    input.manifestFile,
  );
  if (!located.ok) return located.reason;

  const manifestPath = path.join(located.resolved, 'package.json');
  let raw: string;
  try {
    raw = await readBoundedRegularFile(
      manifestPath,
      MANIFEST_MAX_BYTES,
      INSTALLED_PACKAGE_FILE,
    );
  } catch (cause) {
    return `installed ${DEVKIT_PACKAGE_NAME} package.json cannot be read (${formatInstallError(cause)})`;
  }
  let rawJson: unknown = null;
  try {
    rawJson = JSON.parse(raw);
  } catch {
    // tolerates: malformed installed package.json is rejected immediately by InstalledPackageIdentitySchema.
  }
  const parsed = InstalledPackageIdentitySchema.safeParse(rawJson);
  if (!parsed.success) {
    return `installed ${DEVKIT_PACKAGE_NAME} package.json is invalid`;
  }
  if (
    parsed.data.name !== DEVKIT_PACKAGE_NAME ||
    parsed.data.version !== input.expectedVersion
  ) {
    return `installed ${DEVKIT_PACKAGE_NAME} is ${parsed.data.name}@${parsed.data.version}, expected DevKit preview version ${DEVKIT_PACKAGE_NAME}@${input.expectedVersion}`;
  }
  return null;
}
