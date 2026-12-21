import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import { normalizePosixPath } from '../../../src/posix-path.ts';
import { walkOutputTree } from '../artifact/output-tree-walk.ts';
import { BUILD_WORKSPACE_DIR_NAME } from './layout.ts';
import { isInsideNextOutputPath } from './stable-build-workspace.ts';

const CHUNK_BYTES = 128 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const MATCH_PREVIEW_TAIL_BYTES = 200;
const MAX_REPORTED_LEAKS = 10;

export interface BuildWorkspacePathLeak {
  readonly file: string;
  readonly kind: 'file-content' | 'symlink-target';
  readonly line: number | null;
  readonly match: string;
}

function normalizeRelative(value: string): string {
  return normalizePosixPath(value).replace(/\/+$/, '');
}

function isPathContinuationByte(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5f // _
  );
}

function isMatchDelimiter(char: string): boolean {
  return /["'`\s,;)\]}\r\n]/.test(char);
}

function extractMatchPreview(text: string, startIndex: number): string {
  const limit = Math.min(text.length, startIndex + MATCH_PREVIEW_TAIL_BYTES);
  let end = startIndex;
  while (end < limit) {
    const ch = text.charAt(end);
    if (isMatchDelimiter(ch)) break;
    end += 1;
  }
  return text.slice(startIndex, end);
}

function findNeedleInString(
  text: string,
  needles: readonly string[],
): { index: number; match: string } | null {
  let earliest: { index: number; match: string } | null = null;
  for (const needle of needles) {
    let from = 0;
    while (from <= text.length - needle.length) {
      const idx = text.indexOf(needle, from);
      if (idx === -1) break;
      const afterIndex = idx + needle.length;
      const boundaryOk =
        afterIndex >= text.length || !isPathContinuationByte(text.charCodeAt(afterIndex));
      if (boundaryOk && (earliest === null || idx < earliest.index)) {
        earliest = { index: idx, match: extractMatchPreview(text, idx) };
        break;
      }
      from = idx + 1;
    }
  }
  return earliest;
}

function countNewlines(buffer: Uint8Array, endExclusive: number): number {
  let count = 0;
  for (let i = 0; i < endExclusive; i += 1) {
    if (buffer[i] === 0x0a) count += 1;
  }
  return count;
}

function findNeedleInBuffer(
  buffer: Buffer,
  needles: readonly Buffer[],
  isEof: boolean,
): { offset: number; needleLength: number } | null {
  let earliest: { offset: number; needleLength: number } | null = null;
  for (const needle of needles) {
    let from = 0;
    while (from <= buffer.length - needle.length) {
      const offset = buffer.indexOf(needle, from);
      if (offset === -1) break;
      const afterOffset = offset + needle.length;
      const boundaryOk =
        afterOffset >= buffer.length
          ? isEof
          : !isPathContinuationByte(buffer[afterOffset] ?? 0);
      if (boundaryOk && (earliest === null || offset < earliest.offset)) {
        earliest = { offset, needleLength: needle.length };
        break;
      }
      from = offset + 1;
    }
  }
  return earliest;
}

async function resolveWorkspaceNeedles(
  workspaceRoot: string,
  runtimeRoot?: string,
): Promise<string[]> {
  const normalizedWorkspace = normalizePosixPath(workspaceRoot).replace(/\/+$/, '');
  const needles = new Set<string>();
  if (normalizedWorkspace.length > 0) needles.add(normalizedWorkspace);
  const resolvedBase = runtimeRoot ?? path.dirname(workspaceRoot);
  try {
    const realBase = await realpath(resolvedBase);
    const realWorkspace = normalizePosixPath(
      path.join(realBase, BUILD_WORKSPACE_DIR_NAME),
    ).replace(/\/+$/, '');
    if (realWorkspace.length > 0) needles.add(realWorkspace);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return [...needles].sort();
}

async function scanRegularFileForWorkspaceLeak(
  absolutePath: string,
  needleBuffers: readonly Buffer[],
  maxNeedleBytes: number,
): Promise<{ line: number; match: string } | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(absolutePath, 'r');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const readBuffer = Buffer.allocUnsafe(CHUNK_BYTES);
    const overlapSize = maxNeedleBytes + MATCH_PREVIEW_TAIL_BYTES;
    let carry = Buffer.alloc(0);
    let lineBeforeCarry = 1;
    let firstChunk = true;

    while (true) {
      const { bytesRead } = await handle.read(readBuffer, 0, CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      const chunk = readBuffer.subarray(0, bytesRead);
      if (firstChunk) {
        firstChunk = false;
        const sniffLength = Math.min(bytesRead, BINARY_SNIFF_BYTES);
        if (chunk.subarray(0, sniffLength).includes(0x00)) {
          return null;
        }
      }
      const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      const hit = findNeedleInBuffer(combined, needleBuffers, false);
      if (hit !== null) {
        const line = lineBeforeCarry + countNewlines(combined, hit.offset);
        const previewEnd = Math.min(
          combined.length,
          hit.offset + hit.needleLength + MATCH_PREVIEW_TAIL_BYTES,
        );
        const sliceText = combined.subarray(hit.offset, previewEnd).toString('utf8');
        const match = extractMatchPreview(sliceText, 0);
        return { line, match };
      }
      if (combined.length > overlapSize) {
        const dropLength = combined.length - overlapSize;
        lineBeforeCarry += countNewlines(combined, dropLength);
        carry = Buffer.from(combined.subarray(dropLength));
      } else {
        carry = Buffer.from(combined);
      }
    }
    if (carry.length > 0) {
      const hit = findNeedleInBuffer(carry, needleBuffers, true);
      if (hit !== null) {
        const line = lineBeforeCarry + countNewlines(carry, hit.offset);
        const previewEnd = Math.min(
          carry.length,
          hit.offset + hit.needleLength + MATCH_PREVIEW_TAIL_BYTES,
        );
        const sliceText = carry.subarray(hit.offset, previewEnd).toString('utf8');
        const match = extractMatchPreview(sliceText, 0);
        return { line, match };
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}

function isExcludedPath(relative: string, excludedPrefixes: readonly string[]): boolean {
  return excludedPrefixes.some(
    (prefix) => relative === prefix || relative.startsWith(`${prefix}/`),
  );
}

/**
 * Inspect built non-Next outputs transferred from `<runtimeRoot>/build-workspace` into
 * `releases/<sha>` for any remaining references to the transient workspace path (both file
 * contents and symlink targets).
 */
export async function findBuildWorkspacePathLeaks(input: {
  releaseRoot: string;
  workspaceRoot: string;
  runtimeRoot?: string;
  outputs: readonly string[];
  excludedPaths?: readonly string[];
  maxLeaks?: number;
}): Promise<BuildWorkspacePathLeak[]> {
  const needles = await resolveWorkspaceNeedles(input.workspaceRoot, input.runtimeRoot);
  if (needles.length === 0) return [];
  const needleBuffers = needles.map((needle) => Buffer.from(needle, 'utf8'));
  const maxNeedleBytes = Math.max(...needleBuffers.map((buf) => buf.length));
  const excludedPrefixes = [
    ...new Set((input.excludedPaths ?? []).map(normalizeRelative).filter(Boolean)),
  ];
  const candidateStarts = [
    ...new Set(input.outputs.map(normalizeRelative).filter(Boolean)),
  ].filter(
    (output) =>
      !isInsideNextOutputPath(output) && !isExcludedPath(output, excludedPrefixes),
  );
  if (candidateStarts.length === 0) return [];

  const maxLeaks = input.maxLeaks ?? MAX_REPORTED_LEAKS;
  const leaks: BuildWorkspacePathLeak[] = [];

  await walkOutputTree({
    root: input.releaseRoot,
    startPaths: candidateStarts,
    includeSymlinks: true,
    allowAbsent: true,
    onEntry: async (entry) => {
      if (entry.kind === 'absent' || entry.kind === 'special') return;
      const relative = normalizeRelative(entry.path);
      if (isInsideNextOutputPath(relative) || isExcludedPath(relative, excludedPrefixes))
        return;

      if (entry.kind === 'symlink') {
        const normalizedTarget = normalizePosixPath(entry.target);
        const hit = findNeedleInString(normalizedTarget, needles);
        if (hit !== null) {
          leaks.push({
            file: relative,
            kind: 'symlink-target',
            line: null,
            match: hit.match,
          });
          if (leaks.length >= maxLeaks) return 'stop';
        }
        return;
      }

      if (relative.endsWith('.map')) return;
      const absolute = path.join(input.releaseRoot, relative);
      const hit = await scanRegularFileForWorkspaceLeak(
        absolute,
        needleBuffers,
        maxNeedleBytes,
      );
      if (hit !== null) {
        leaks.push({
          file: relative,
          kind: 'file-content',
          line: hit.line,
          match: hit.match,
        });
        if (leaks.length >= maxLeaks) return 'stop';
      }
    },
  });

  return leaks;
}

/**
 * Fail-closed gate invoked immediately after `withStableBuildWorkspace` clears the transient
 * workspace: refuses built non-Next outputs that still embed `<runtimeRoot>/build-workspace` so
 * broken bundles never reach finalization or activation.
 */
export async function assertNoBuildWorkspacePathLeaks(input: {
  releaseRoot: string;
  workspaceRoot: string;
  runtimeRoot?: string;
  outputs: readonly string[];
  excludedPaths?: readonly string[];
}): Promise<void> {
  const leaks = await findBuildWorkspacePathLeaks(input);
  if (leaks.length === 0) return;
  const lines = leaks.map((leak) =>
    leak.kind === 'symlink-target'
      ? `  - ${leak.file} (symlink -> ${leak.match})`
      : `  - ${leak.file}:${leak.line} (${leak.match})`,
  );
  throw new Error(
    `build-workspace-path-leak: ${leaks.length} built output(s) transferred from ${input.workspaceRoot} still reference the transient build-workspace path (which is cleared before activation and will fail with ENOENT at runtime):\n${lines.join('\n')}\nReplace CJS __dirname/__filename with import.meta.dir/import.meta.url or static asset imports (import ... with { type: 'text' }), and mark CJS dependencies that resolve runtime files via __dirname as --external.`,
  );
}
