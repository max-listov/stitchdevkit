import {
  commandText,
  GitShaSchema,
  requireExitZero,
  runFiniteCommand,
} from '../../../src/index.ts';
import type { ComponentGraph } from '../plan/component-plan.ts';

const GIT_COMMAND_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * List repository paths under `paths` that changed since `sinceCommit` (staged, unstaged,
 * or untracked non-ignored files), without touching `.git/index`. Throws on non-zero git
 * exit (fail closed on missing commits or shallow checkouts).
 */
export async function changedPathsSince(
  repositoryRoot: string,
  sinceCommit: string,
  paths: readonly string[],
): Promise<string[]> {
  const commit = GitShaSchema.parse(sinceCommit.trim());
  if (paths.length === 0) return [];

  const [diffOutcome, untrackedOutcome] = await Promise.all([
    runFiniteCommand({
      argv: [
        'git',
        '--no-optional-locks',
        '-c',
        'core.quotepath=false',
        'diff',
        '--name-only',
        commit,
        '--',
        ...paths,
      ],
      cwd: repositoryRoot,
      environment: 'ambient',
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
        ...paths,
      ],
      cwd: repositoryRoot,
      environment: 'ambient',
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
 * and their `dependencies`, stripping trailing `/**` suffixes. Throws if `componentId`
 * or a referenced dependency is not declared in `graph`.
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
      const stripped = pattern.replace(/\/\*\*$/u, '');
      if (stripped.length > 0) collected.add(stripped);
    }
    for (const dependency of component.dependencies) {
      visit(dependency);
    }
  };

  visit(componentId);
  return [...collected].sort();
}
