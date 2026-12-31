import path from 'node:path';

/** A path inside the repository in its one spelling; a path that leaves it is refused. */
export function canonicalRepositoryPath(value: string): string {
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'));
  if (
    normalized === '.' ||
    normalized.startsWith('/') ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error(`Managed consumer path escapes repository: ${value}`);
  }
  return normalized;
}
