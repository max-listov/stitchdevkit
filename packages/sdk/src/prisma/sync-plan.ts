import { z } from 'zod';
import { canonicalDigest, sha256Hex } from '../canonical-json.ts';

export const PRISMA_FINGERPRINT_FILENAME = '.devkit-prisma-fingerprint.json';

const Sha256HexPattern = /^[a-f0-9]{64}$/u;

export const PrismaFingerprintSchema = z.strictObject({
  schema: z.literal('devkit-prisma-fingerprint/v1'),
  inputDigest: z.string().regex(Sha256HexPattern),
  outputDigest: z.string().regex(Sha256HexPattern),
  schemaFiles: z.array(z.string().min(1)).min(1),
  generators: z.record(z.string().min(1), z.string().min(1)),
});

export type PrismaFingerprint = z.infer<typeof PrismaFingerprintSchema>;

/** Entry modules imported directly by consumers; written last so file watchers reload on a complete tree. */
const ENTRY_MODULE_PATHS: ReadonlySet<string> = new Set([
  'client.ts',
  'enums.ts',
  'browser.ts',
  'models.ts',
  'index.ts',
  'default.ts',
  'client.js',
  'enums.js',
  'browser.js',
  'models.js',
  'index.js',
  'default.js',
]);

export interface PrismaClientSyncPlan {
  /** Relative paths to write atomically in watch-safe order: added, changed, then entrypoints. */
  readonly write: string[];
  /** Relative paths to remove after all writes complete. */
  readonly remove: string[];
  /** Number of target files whose bytes are already identical. */
  readonly unchanged: number;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  return Buffer.compare(left, right) === 0;
}

/**
 * Plan a watch-safe incremental sync from `current` generated files to `next` generated files.
 * Unchanged files are skipped, added and non-entry changed files land before entrypoints,
 * and stale files are removed only after every replacement is on disk.
 */
export function planPrismaClientSync(
  current: ReadonlyMap<string, Uint8Array>,
  next: ReadonlyMap<string, Uint8Array>,
): PrismaClientSyncPlan {
  const added: string[] = [];
  const changed: string[] = [];
  const entries: string[] = [];
  let unchanged = 0;

  for (const [relativePath, nextBytes] of [...next].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const existing = current.get(relativePath);
    if (existing !== undefined && bytesEqual(existing, nextBytes)) {
      unchanged += 1;
      continue;
    }
    if (ENTRY_MODULE_PATHS.has(relativePath)) entries.push(relativePath);
    else if (existing === undefined) added.push(relativePath);
    else changed.push(relativePath);
  }

  const remove = [...current.keys()]
    .filter((relativePath) => !next.has(relativePath))
    .sort((a, b) => a.localeCompare(b));

  return {
    write: [...added, ...changed, ...entries],
    remove,
    unchanged,
  };
}

/** Deterministic SHA-256 over all inputs that determine generated Prisma client bytes. */
export function computePrismaInputDigest(input: {
  readonly schemaFiles: ReadonlyMap<string, Uint8Array>;
  readonly generatorVersions: Readonly<Record<string, string>>;
  readonly tsconfigFiles: ReadonlyMap<string, Uint8Array>;
  readonly packageType: string | null;
}): string {
  const schemas = [...input.schemaFiles]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, bytes]) => [file, sha256Hex(bytes)]);
  const generators = Object.entries(input.generatorVersions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, version]) => [name, version]);
  const tsconfigs = [...input.tsconfigFiles]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, bytes]) => [file, sha256Hex(bytes)]);

  return canonicalDigest({
    schema: 'devkit-prisma-input/v1',
    schemas,
    generators,
    tsconfigs,
    packageType: input.packageType,
  });
}

/** Deterministic SHA-256 over every generated file inside an output directory (excluding the stamp). */
export function computePrismaOutputDigest(
  files: ReadonlyMap<string, Uint8Array>,
): string {
  const entries = [...files]
    .filter(([relativePath]) => relativePath !== PRISMA_FINGERPRINT_FILENAME)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([relativePath, bytes]) => [relativePath, sha256Hex(bytes)]);
  return canonicalDigest({
    schema: 'devkit-prisma-output/v1',
    files: entries,
  });
}
