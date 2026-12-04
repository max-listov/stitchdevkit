import { realpath } from 'node:fs/promises';
import { isolatedGitEnvironment } from '../../../src/git-environment.ts';
import {
  type CommandEnvironment,
  commandText,
  GitShaSchema,
  requireExitZero,
  runFiniteCommand,
} from '../../../src/index.ts';
import type { ComponentGraph } from '../plan/component-plan.ts';

const GIT_COMMAND_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
const UNSUPPORTED_GIT_GLOB_CHARS = /[{}!]/u;

/** Options controlling isolated git queries in `changedPathsSince`. */
export interface ChangedPathsSinceOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Verify that `repositoryRoot` is the root of a Git working tree (never a subdirectory or
 * bare repository), so repository-relative pathspecs cannot silently evaluate to empty.
 */
export async function assertGitWorktreeRoot(
  repositoryRoot: string,
  environment: CommandEnvironment,
): Promise<string> {
  const outcome = await runFiniteCommand({
    argv: [
      'git',
      '--no-optional-locks',
      'rev-parse',
      '--is-inside-work-tree',
      '--show-toplevel',
    ],
    cwd: repositoryRoot,
    environment,
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  requireExitZero(outcome, 'git rev-parse --show-toplevel');
  const lines = parseLines(commandText(outcome, 'stdout', { trim: true }));
  if (lines[0] !== 'true' || !lines[1]) {
    throw new Error(`Expected a Git working tree root: ${repositoryRoot}`);
  }
  const [canonicalInput, canonicalTop] = await Promise.all([
    realpath(repositoryRoot),
    realpath(lines[1]),
  ]);
  if (canonicalInput !== canonicalTop) {
    throw new Error(
      `Expected Git repository root ${canonicalTop}, received subdirectory ${canonicalInput}`,
    );
  }
  return canonicalTop;
}

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertSafeGitRelativePath(value: string): string {
  if (value.length === 0 || value.trim() !== value) {
    throw new Error(`Shipping path must be a non-empty trimmed relative path: ${value}`);
  }
  if (
    hasAsciiControlChar(value) ||
    value.startsWith('/') ||
    value.startsWith('-') ||
    value.endsWith('/') ||
    value.includes(':') ||
    value.includes('\\') ||
    value.includes('//') ||
    UNSUPPORTED_GIT_GLOB_CHARS.test(value) ||
    value.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error(
      `Shipping path contains an unsafe git path or unsupported glob syntax: ${value}`,
    );
  }
  return value;
}

function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * List repository paths under `paths` that changed since `sinceCommit` (staged, unstaged,
 * or untracked non-ignored files), without touching `.git/index`. Verifies `repositoryRoot`
 * is the Git worktree root, runs git in a declared environment isolated from parent
 * `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` variables, refuses magic pathspecs,
 * unsupported brace/negation globs and traversal segments, and throws on non-zero git exit
 * (fail closed on missing commits, non-commit SHAs, or shallow checkouts).
 */
export async function changedPathsSince(
  repositoryRoot: string,
  sinceCommit: string,
  paths: readonly string[],
  options?: ChangedPathsSinceOptions,
): Promise<string[]> {
  const commit = GitShaSchema.parse(sinceCommit.trim());
  const environment = isolatedGitEnvironment(options?.env);
  const worktreeRoot = await assertGitWorktreeRoot(repositoryRoot, environment);
  if (paths.length === 0) {
    const verifyCommit = await runFiniteCommand({
      argv: ['git', '--no-optional-locks', 'rev-parse', '--verify', `${commit}^{commit}`],
      cwd: worktreeRoot,
      environment,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 64 * 1024 } },
      timeoutMs: GIT_COMMAND_TIMEOUT_MS,
    });
    requireExitZero(verifyCommit, `git rev-parse --verify ${commit}^{commit}`);
    return [];
  }
  const validatedPaths = paths.map((entry) => assertSafeGitRelativePath(entry));

  const [diffOutcome, untrackedOutcome] = await Promise.all([
    runFiniteCommand({
      argv: [
        'git',
        '--no-optional-locks',
        '-c',
        'core.quotepath=false',
        'diff',
        '--no-ext-diff',
        '--name-only',
        `${commit}^{commit}`,
        '--',
        ...validatedPaths,
      ],
      cwd: worktreeRoot,
      environment,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: GIT_OUTPUT_MAX_BYTES } },
      timeoutMs: GIT_COMMAND_TIMEOUT_MS,
    }),
    runFiniteCommand({
      argv: [
        'git',
        '--no-optional-locks',
        '-c',
        'core.quotepath=false',
        'ls-files',
        '--others',
        '--exclude-standard',
        '--',
        ...validatedPaths,
      ],
      cwd: worktreeRoot,
      environment,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: GIT_OUTPUT_MAX_BYTES } },
      timeoutMs: GIT_COMMAND_TIMEOUT_MS,
    }),
  ]);

  requireExitZero(diffOutcome, `git diff --name-only ${commit}`);
  requireExitZero(untrackedOutcome, 'git ls-files --others --exclude-standard');

  const combined = new Set<string>([
    ...parseLines(commandText(diffOutcome, 'stdout', { trim: true, invalid: 'replace' })),
    ...parseLines(
      commandText(untrackedOutcome, 'stdout', { trim: true, invalid: 'replace' }),
    ),
  ]);
  return [...combined].sort();
}

/**
 * Collect transitive shipping path prefixes for `componentId` across `graph.components`
 * and their `dependencies`, stripping trailing `/**` and `/` suffixes. Throws if
 * `componentId` or a referenced dependency is not declared in `graph`, or if an input
 * pattern reduces to an empty path or uses unsupported git pathspec syntax.
 */
export function componentShippingPaths(
  graph: ComponentGraph,
  componentId: string,
): string[] {
  const byId = new Map(graph.components.map((component) => [component.id, component]));
  if (!byId.has(componentId)) {
    throw new Error(`Unknown component in component graph: ${componentId}`);
  }

  const visited = new Set<string>();
  const collected = new Set<string>();

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    const component = byId.get(id);
    if (!component) {
      throw new Error(`Unknown component dependency in component graph: ${id}`);
    }
    visited.add(id);
    for (const pattern of component.inputs) {
      const stripped = pattern
        .trim()
        .replace(/\/\*\*$/u, '')
        .replace(/\/+$/u, '');
      if (stripped.length === 0 || stripped === '**' || stripped === '*') {
        throw new Error(
          `Component ${id} declares an empty or root-wildcard shipping input: ${pattern}`,
        );
      }
      collected.add(assertSafeGitRelativePath(stripped));
    }
    for (const dependency of component.dependencies) {
      visit(dependency);
    }
  };

  visit(componentId);
  return [...collected].sort();
}
