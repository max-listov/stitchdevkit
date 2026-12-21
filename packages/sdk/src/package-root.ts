import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Only the standalone builder sets this location relative to its emitted entry. */
declare const DEVKIT_PACKAGE_ROOT_FROM_ENTRY: string | undefined;

/** Source and emitted modules live in src; a bundled executable binds its own location. */
export const devkitPackageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  typeof DEVKIT_PACKAGE_ROOT_FROM_ENTRY === 'undefined'
    ? '..'
    : DEVKIT_PACKAGE_ROOT_FROM_ENTRY,
);

/** Standalone `bun build --compile` binaries resolve inside Bun's virtual `/$bunfs` filesystem. */
export function isVirtualPackageRoot(packageRoot: string): boolean {
  return packageRoot.includes('$bunfs');
}
