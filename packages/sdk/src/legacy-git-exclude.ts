import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from './command.ts';
import { relativePosix } from './consumer-manifest-discovery.ts';
import { readTextOrNull } from './fs-presence.ts';
import { writeProjectFile } from './project-file.ts';

/**
 * Single fenced block shared by retired `.devkit/trials/` and `.devkit/dev-tarballs/` entries
 * in a Git repository's `info/exclude`. Patterns are removed individually so migrating one
 * package never exposes another legacy marker still on disk.
 */
const EXCLUDE_BLOCK_START = '# stitchdevkit-dev-delivery:start';
const EXCLUDE_BLOCK_END = '# stitchdevkit-dev-delivery:end';
const GIT_PROBE_TIMEOUT_MS = 10_000;
const GIT_PROBE_OUTPUT_LIMIT = 65_536;

interface GitExcludeTarget {
  readonly excludeFile: string;
  readonly patterns: readonly string[];
}

async function resolveGitExcludeTarget(
  consumerRoot: string,
  paths: readonly string[],
): Promise<GitExcludeTarget | null> {
  const probed = await runFiniteCommand({
    argv: ['git', 'rev-parse', '--show-toplevel', '--git-path', 'info/exclude'],
    cwd: consumerRoot,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: GIT_PROBE_OUTPUT_LIMIT } },
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (probed.exitCode !== 0) return null;
  const lines = commandText(probed, 'stdout', { trim: true })
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const [rawTopLevel, rawExcludePath] = lines;
  if (!rawTopLevel || !rawExcludePath) return null;

  const [topLevel, resolvedConsumer] = await Promise.all([
    realpath(rawTopLevel),
    realpath(consumerRoot),
  ]);
  const relativeConsumer = relativePosix(topLevel, resolvedConsumer);
  if (relativeConsumer === '..' || relativeConsumer.startsWith('../')) return null;

  const basePrefix = relativeConsumer === '.' ? '' : `/${relativeConsumer}`;
  return {
    excludeFile: path.resolve(consumerRoot, rawExcludePath),
    patterns: paths.map((relative) => `${basePrefix}/${relative}`),
  };
}

function splitExcludeLines(content: string): string[] {
  if (content.length === 0) return [];
  const normalized = content.replace(/\r\n/gu, '\n');
  const trimmedTrailing = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return trimmedTrailing.length === 0 ? [] : trimmedTrailing.split('\n');
}

function stripExcludePatterns(existing: string, patterns: readonly string[]): string {
  const lines = splitExcludeLines(existing);
  const startIndex = lines.indexOf(EXCLUDE_BLOCK_START);
  const endIndex =
    startIndex >= 0 ? lines.indexOf(EXCLUDE_BLOCK_END, startIndex + 1) : -1;
  if (startIndex < 0 || endIndex <= startIndex) return existing;

  const before = lines.slice(0, startIndex);
  const inside = lines
    .slice(startIndex + 1, endIndex)
    .filter((line) => line.trim().length > 0);
  const after = lines.slice(endIndex + 1);
  const nextInside = inside.filter((line) => !patterns.includes(line));
  const nextLines =
    nextInside.length === 0
      ? [...before, ...after]
      : [...before, EXCLUDE_BLOCK_START, ...nextInside, EXCLUDE_BLOCK_END, ...after];
  return nextLines.length === 0 ? '' : `${nextLines.join('\n')}\n`;
}

/**
 * Remove exact retired exclude patterns from the consumer's `.git/info/exclude` (resolving
 * worktree paths via Git), and drop the fenced block itself once no patterns remain inside it.
 */
export async function removeLegacyGitExclude(
  consumerRoot: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  const target = await resolveGitExcludeTarget(consumerRoot, paths);
  if (!target) return;
  const existing = await readTextOrNull(target.excludeFile);
  if (existing === null) return;
  const next = stripExcludePatterns(existing, target.patterns);
  if (next === existing) return;
  await writeProjectFile(target.excludeFile, next);
}
