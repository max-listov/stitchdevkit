import { compareCodeUnits, normalizeArtifactPosixPath } from './artifact-path.ts';
import { walkOutputTree } from './output-tree-walk.ts';

/**
 * Maximum number of entries a portable artifact may declare.
 *
 * Each entry expands into several canonical JSON nodes when computing
 * `contentDigest` and validating the manifest against `CANONICAL_JSON_LIMITS`.
 * Bounding the count before hashing fails fast with an actionable refusal
 * instead of tripping the generic canonical JSON node ceiling after hashing
 * tens of thousands of files (typically an accidental full `node_modules`).
 */
export const PORTABLE_ARTIFACT_MAX_FILES = 100_000;

/** Maximum number of largest declared outputs named in an overflow refusal. */
const PORTABLE_ARTIFACT_TOP_OUTPUTS = 5;

export interface OutputFileCount {
  output: string;
  files: number;
}

export class PortableArtifactFileLimitError extends Error {
  readonly code = 'portable-artifact-too-many-files';
  readonly fileCount: number;
  readonly maxFiles: number;
  readonly truncated: boolean;
  readonly topOutputs: readonly OutputFileCount[];

  constructor(input: {
    fileCount: number;
    maxFiles: number;
    truncated: boolean;
    topOutputs: readonly OutputFileCount[];
  }) {
    const countLabel = input.truncated
      ? `at least ${input.fileCount}`
      : String(input.fileCount);
    const topSummary =
      input.topOutputs.length > 0
        ? ` (largest outputs: ${input.topOutputs.map((entry) => `${entry.output}=${entry.files}`).join(', ')})`
        : '';
    super(
      `portable-artifact-too-many-files: portable artifact contains ${countLabel} files, exceeding the limit of ${input.maxFiles}${topSummary}. Narrow declared outputs (do not include a full node_modules tree) or switch to buildMode: 'build-in-place'.`,
    );
    this.name = 'PortableArtifactFileLimitError';
    this.fileCount = input.fileCount;
    this.maxFiles = input.maxFiles;
    this.truncated = input.truncated;
    this.topOutputs = input.topOutputs;
  }
}

/**
 * Attribute each file to the most specific declared output containing it,
 * or to its top-level path segment when no declared outputs were supplied.
 */
export function summarizeOutputsByFileCount(
  files: readonly string[],
  declaredOutputs?: readonly string[],
  topLimit = PORTABLE_ARTIFACT_TOP_OUTPUTS,
): OutputFileCount[] {
  const normalizedOutputs = (declaredOutputs ?? [])
    .map(normalizeArtifactPosixPath)
    .filter((entry) => entry.length > 0)
    .sort((left, right) => right.length - left.length || compareCodeUnits(left, right));
  const counts = new Map<string, number>();
  for (const file of files) {
    const normalizedFile = normalizeArtifactPosixPath(file);
    const matched = normalizedOutputs.find(
      (output) => normalizedFile === output || normalizedFile.startsWith(`${output}/`),
    );
    const bucket = matched ?? normalizedFile.split('/')[0] ?? normalizedFile;
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([output, count]) => ({ output, files: count }))
    .sort(
      (left, right) =>
        right.files - left.files || compareCodeUnits(left.output, right.output),
    )
    .slice(0, topLimit);
}

/** Refuse before hashing when a portable artifact exceeds its entry limit. */
export function assertPortableArtifactFileBudget(
  files: readonly string[],
  options?: {
    maxFiles?: number | undefined;
    outputs?: readonly string[] | undefined;
    truncated?: boolean | undefined;
  },
): void {
  const maxFiles = options?.maxFiles ?? PORTABLE_ARTIFACT_MAX_FILES;
  if (files.length <= maxFiles && options?.truncated !== true) return;
  throw new PortableArtifactFileLimitError({
    fileCount: files.length,
    maxFiles,
    truncated: options?.truncated === true,
    topOutputs: summarizeOutputsByFileCount(files, options?.outputs),
  });
}

export interface CollectedArtifactEntries {
  files: string[];
  symlinks: Array<{ path: string; target: string }>;
  special: string | null;
  truncated: boolean;
}

/**
 * Walk a portable artifact tree without following symlinks, enforcing the entry
 * count ceiling before any file is hashed.
 */
export async function collectPortableArtifactEntries(
  root: string,
  options?: { maxFiles?: number | undefined },
): Promise<CollectedArtifactEntries> {
  const files: string[] = [];
  const symlinks: Array<{ path: string; target: string }> = [];
  let special: string | null = null;
  const { truncated } = await walkOutputTree({
    root,
    maxEntries: options?.maxFiles,
    onEntry: (entry) => {
      if (entry.kind === 'special') {
        special = entry.path;
        return 'stop';
      }
      if (entry.kind === 'symlink') {
        symlinks.push({ path: entry.path, target: entry.target });
        return;
      }
      if (entry.kind === 'file') {
        files.push(entry.path);
      }
    },
  });
  return {
    files: files.sort(compareCodeUnits),
    symlinks: symlinks.sort((left, right) => compareCodeUnits(left.path, right.path)),
    special,
    truncated,
  };
}
