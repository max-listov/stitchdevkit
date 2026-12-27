import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  type CommandEnvironment,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../../../src/command.ts';
import { isolatedGitEnvironment } from '../../../src/git-environment.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { BUN_TEST_FILE } from '../node/bun-test-files.ts';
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

/** A quoted string that ends in the name of a test: an import of it, a file read by name, an entry of a manifest. */
const QUOTED_TEST_NAME = '[\'"`][^\'"`]*[._](test|spec)([.][cm]?[jt]sx?)?[\'"`]';

const withoutSourceExtension = (file: string): string =>
  path.posix.basename(file).replace(/\.[cm]?[jt]sx?$/u, '');

/** The tests that a file which is not a test names, by their names without the extension. */
async function testsNamedByProgram(
  cwd: string,
  environment: CommandEnvironment,
  paths: readonly string[],
): Promise<Set<string>> {
  const outcome = await runFiniteCommand({
    argv: [
      'git',
      '--no-optional-locks',
      '-c',
      'core.quotepath=false',
      'grep',
      '--untracked',
      '-I',
      '-z',
      '--no-color',
      '--only-matching',
      '-E',
      '-e',
      QUOTED_TEST_NAME,
      '--',
      ...paths,
    ],
    cwd,
    environment,
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: GIT_OUTPUT_MAX_BYTES } },
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  /* `git grep` ends with 1 when nothing matched. */
  if (outcome.exitCode !== 1) requireExitZero(outcome, 'git grep');
  const named = new Set<string>();
  for (const line of parseLines(
    commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
  )) {
    const [file = '', match = ''] = line.split('\0');
    if (!BUN_TEST_FILE.test(file)) named.add(withoutSourceExtension(match.slice(1, -1)));
  }
  return named;
}

/**
 * List repository paths under `paths` that changed since `sinceCommit` (staged, unstaged,
 * or untracked non-ignored files), without touching `.git/index`. Verifies `repositoryRoot`
 * is the Git worktree root, runs git in a declared environment isolated from parent
 * `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` variables, refuses magic pathspecs,
 * unsupported brace/negation globs and traversal segments, and throws on non-zero git exit
 * (fail closed on missing commits, non-commit SHAs, or shallow checkouts).
 *
 * A changed test (`*.test.*`, `*.spec.*`, `*_test.*`, `*_spec.*`) is no part of what ships and is left
 * out, unless a file under `paths` that is not a test names it: then the program may take it.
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
  const changed = [...combined].sort();
  if (!changed.some((file) => BUN_TEST_FILE.test(file))) return changed;
  const named = await testsNamedByProgram(worktreeRoot, environment, validatedPaths);
  return changed.filter(
    (file) => !BUN_TEST_FILE.test(file) || named.has(withoutSourceExtension(file)),
  );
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
