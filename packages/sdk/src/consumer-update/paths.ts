import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../fs-presence.ts';

export function consumerPath(root: string, relative: string, field: string): string {
  if (path.isAbsolute(relative)) throw new Error(`${field} must be relative`);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relative);
  const prefix = `${resolvedRoot}${path.sep}`;
  if (resolved !== resolvedRoot && !resolved.startsWith(prefix)) {
    throw new Error(`${field} escapes consumer root: ${relative}`);
  }
  return resolved;
}

export function fileSpec(fromPackageFile: string, archive: string): string {
  const relative = path
    .relative(path.dirname(fromPackageFile), archive)
    .replaceAll('\\', '/');
  return `file:${relative.startsWith('.') ? relative : `./${relative}`}`;
}

export function archiveFromSpec(packageFile: string, spec: string): string | null {
  if (!spec.startsWith('file:')) return null;
  return path.resolve(path.dirname(packageFile), spec.slice('file:'.length));
}

async function nearestExistingAncestor(file: string): Promise<string> {
  let current = file;
  for (;;) {
    try {
      return await realpath(current);
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) throw new Error(`No existing ancestor for ${file}`);
      current = parent;
    }
  }
}

export async function assertConsumerPath(
  consumerRoot: string,
  file: string,
  field: string,
): Promise<void> {
  const resolvedRoot = path.resolve(consumerRoot);
  const resolvedFile = path.resolve(file);
  const lexicalPrefix = `${resolvedRoot}${path.sep}`;
  if (resolvedFile !== resolvedRoot && !resolvedFile.startsWith(lexicalPrefix)) {
    throw new Error(`${field} escapes consumer root: ${file}`);
  }
  const realRoot = await realpath(resolvedRoot);
  const realAncestor = await nearestExistingAncestor(resolvedFile);
  const realPrefix = `${realRoot}${path.sep}`;
  if (realAncestor !== realRoot && !realAncestor.startsWith(realPrefix)) {
    throw new Error(`${field} escapes consumer root through a symlink: ${file}`);
  }
}
