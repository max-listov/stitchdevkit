import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from 'stitchdevkit';
import { readTextOrNull } from 'stitchdevkit/fs';
import { writeFileAtomic } from 'stitchkit/files';
import { ambientEnvironmentWithoutInspector } from '../../packages/sdk/src/command.ts';
import {
  CONSUMER_DEV_BACKUP_REL,
  CONSUMER_DEV_TARBALL_DIR_REL,
} from '../../packages/sdk/src/consumer-dev-delivery-spec.ts';
import { relativePosix } from '../../packages/sdk/src/installed-npm-declarations.ts';

const EXCLUDE_BLOCK_START = '# stitchdevkit-dev-delivery:start';
const EXCLUDE_BLOCK_END = '# stitchdevkit-dev-delivery:end';
const GIT_PROBE_TIMEOUT_MS = 10_000;
const GIT_PROBE_OUTPUT_LIMIT = 65_536;

interface ConsumerGitExcludeTarget {
  readonly excludeFile: string;
  readonly patterns: readonly [string, string];
}

async function resolveConsumerGitExcludeTarget(
  consumerRoot: string,
): Promise<ConsumerGitExcludeTarget | null> {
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
    patterns: [
      `${basePrefix}/${CONSUMER_DEV_BACKUP_REL}`,
      `${basePrefix}/${CONSUMER_DEV_TARBALL_DIR_REL}/`,
    ],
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

function updateGitExcludeContent(
  existing: string,
  patterns: readonly string[],
  mode: 'add' | 'remove',
): string {
  const lines = splitExcludeLines(existing);
  const startIndex = lines.indexOf(EXCLUDE_BLOCK_START);
  const endIndex =
    startIndex >= 0 ? lines.indexOf(EXCLUDE_BLOCK_END, startIndex + 1) : -1;

  if (startIndex >= 0 && endIndex > startIndex) {
    const before = lines.slice(0, startIndex);
    const inside = lines
      .slice(startIndex + 1, endIndex)
      .filter((line) => line.trim().length > 0);
    const after = lines.slice(endIndex + 1);
    const nextInside =
      mode === 'add'
        ? [...inside, ...patterns.filter((pattern) => !inside.includes(pattern))]
        : inside.filter((line) => !patterns.includes(line));
    const nextLines =
      nextInside.length === 0
        ? [...before, ...after]
        : [...before, EXCLUDE_BLOCK_START, ...nextInside, EXCLUDE_BLOCK_END, ...after];
    return nextLines.length === 0 ? '' : `${nextLines.join('\n')}\n`;
  }

  if (mode === 'remove') return existing;
  const nextLines = [...lines, EXCLUDE_BLOCK_START, ...patterns, EXCLUDE_BLOCK_END];
  return `${nextLines.join('\n')}\n`;
}

/**
 * Add this consumer's temporary `.devkit` dev-delivery paths to `.git/info/exclude`
 * inside a reversible fenced block so `git status` stays clean without mutating `.gitignore`.
 */
export async function addConsumerDevDeliveryGitExclude(
  consumerRoot: string,
): Promise<void> {
  const target = await resolveConsumerGitExcludeTarget(consumerRoot);
  if (!target) return;
  const existing = (await readTextOrNull(target.excludeFile)) ?? '';
  const next = updateGitExcludeContent(existing, target.patterns, 'add');
  if (next === existing) return;
  await mkdir(path.dirname(target.excludeFile), { recursive: true });
  await writeFileAtomic(target.excludeFile, next);
}

/**
 * Remove this consumer's temporary `.devkit` dev-delivery paths from `.git/info/exclude`,
 * deleting the fenced block cleanly once empty.
 */
export async function removeConsumerDevDeliveryGitExclude(
  consumerRoot: string,
): Promise<void> {
  const target = await resolveConsumerGitExcludeTarget(consumerRoot);
  if (!target) return;
  const existing = await readTextOrNull(target.excludeFile);
  if (existing === null) return;
  const next = updateGitExcludeContent(existing, target.patterns, 'remove');
  if (next === existing) return;
  await writeFileAtomic(target.excludeFile, next);
}
