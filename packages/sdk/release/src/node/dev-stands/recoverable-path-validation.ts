import { DevStandError } from './errors.ts';

/** What a tree is renamed to before it is removed; an interrupted park leaves entries of this name behind. */
export const DEV_STAND_PARKING_PREFIX = '.devkit-parking-';

/**
 * Un-overridable denylist of path segments (matched case-insensitively) that parking may never
 * traverse or delete: source trees, VCS, databases, secrets, manifests and lockfiles.
 */
const FORBIDDEN_SEGMENTS = new Set([
  '.git',
  '.hg',
  '.svn',
  'src',
  'prisma',
  'migrations',
  'data',
  'db',
  'database',
  'databases',
  'volumes',
  'uploads',
  'storage',
  'secrets',
  'certs',
  'keys',
  'docs',
  'package.json',
  'bun.lock',
  'package-lock.json',
  'tsconfig.json',
  '.passport.json',
]);

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.sqlite(?:\d*(?:-(?:wal|shm|journal))?)?$/i,
  /\.db$/i,
  /\.sql$/i,
  /\.pem$/i,
  /\.key$/i,
];

/** The only leaf directory or build-info names parking is ever allowed to remove. */
const RECOVERABLE_LEAF_NAMES = new Set([
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.cache',
  'dist',
  'build',
  'out',
  '.output',
  'coverage',
  '.venv',
  'target',
  '.tsbuildinfo',
]);

function isForbiddenSegment(segment: string): boolean {
  return (
    FORBIDDEN_SEGMENTS.has(segment.toLowerCase()) ||
    FORBIDDEN_PATTERNS.some((pattern) => pattern.test(segment))
  );
}

/** Pure relative path normalization without filesystem or engine imports. */
function normalizeRelativeRecoverablePath(rawPath: string): string {
  if (rawPath.length === 0 || rawPath.includes('\0')) {
    throw new DevStandError(
      'recoverable-path-forbidden',
      `recoverable path is malformed: ${rawPath}`,
    );
  }
  const slashed = rawPath.replaceAll('\\', '/');
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) {
    throw new DevStandError(
      'recoverable-path-forbidden',
      `recoverable path escapes project root: ${rawPath}`,
    );
  }
  const parts: string[] = [];
  for (const segment of slashed.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new DevStandError(
        'recoverable-path-forbidden',
        `recoverable path escapes project root: ${rawPath}`,
      );
    }
    parts.push(segment);
  }
  if (parts.length === 0) {
    throw new DevStandError(
      'recoverable-path-forbidden',
      `recoverable path escapes project root: ${rawPath}`,
    );
  }
  return parts.join('/');
}

/** Validates one relative recoverable path against the hardcoded denylist and leaf allowlist. */
export function validateRecoverablePath(rawPath: string): string {
  const normalized = normalizeRelativeRecoverablePath(rawPath);
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (isForbiddenSegment(segment)) {
      throw new DevStandError(
        'recoverable-path-forbidden',
        `recoverable path hits protected segment "${segment}": ${normalized}`,
      );
    }
  }
  const leaf = segments.at(-1) ?? '';
  if (!RECOVERABLE_LEAF_NAMES.has(leaf)) {
    throw new DevStandError(
      'recoverable-path-forbidden',
      `recoverable path leaf "${leaf}" is not in the recoverable allowlist: ${normalized}`,
    );
  }
  return normalized;
}
