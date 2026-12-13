import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from './bounded-file.ts';
import { isMissing } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';

const MANIFEST_MAX_BYTES = 1_048_576;

const InstalledPackageIdentitySchema = z.object({
  name: z.string(),
  version: z.string(),
});

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isInsideDirectory(parentReal: string, candidateReal: string): boolean {
  const relative = path.relative(parentReal, candidateReal);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Why `<boundaryRoot>/node_modules/stitchdevkit` is not the working-tree DevKit of `expectedVersion`
 * a consumer delivery installed (it is missing, broken, outside the boundary or another package), or
 * `null` when it is.
 */
export async function verifyInstalledDevModuleAtBoundary(
  boundaryRoot: string,
  expectedVersion: string,
): Promise<string | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(boundaryRoot);
  } catch (cause) {
    return `cannot canonicalize consumer root ${boundaryRoot} (${formatError(cause)})`;
  }
  const candidate = path.join(boundaryRoot, 'node_modules', DEVKIT_PACKAGE_NAME);
  try {
    await lstat(candidate);
  } catch (cause) {
    if (isMissing(cause)) {
      return `node_modules/${DEVKIT_PACKAGE_NAME} is missing for active dev-delivery build`;
    }
    return `cannot inspect node_modules/${DEVKIT_PACKAGE_NAME} (${formatError(cause)})`;
  }
  let resolvedModule: string;
  try {
    resolvedModule = await realpath(candidate);
  } catch (cause) {
    return `node_modules/${DEVKIT_PACKAGE_NAME} is broken (${formatError(cause)})`;
  }
  if (!isInsideDirectory(realRoot, resolvedModule)) {
    return `node_modules/${DEVKIT_PACKAGE_NAME} resolves outside ${boundaryRoot}`;
  }
  const manifestPath = path.join(resolvedModule, 'package.json');
  let raw: string;
  try {
    raw = await readBoundedRegularFile(manifestPath, MANIFEST_MAX_BYTES);
  } catch (cause) {
    return `installed ${DEVKIT_PACKAGE_NAME} package.json cannot be read (${formatError(cause)})`;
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
    parsed.data.version !== expectedVersion
  ) {
    return `installed ${DEVKIT_PACKAGE_NAME} is ${parsed.data.name}@${parsed.data.version}, expected dev-delivery version ${DEVKIT_PACKAGE_NAME}@${expectedVersion}`;
  }
  return null;
}
