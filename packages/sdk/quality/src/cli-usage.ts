import type { QUALITY_COMMANDS } from './quality-operations.ts';

type Operation = (typeof QUALITY_COMMANDS)[number];

/** Operations that print a help of their own, longer than one line. */
type TellsItself =
  | 'backlog'
  | 'doc-blocks'
  | 'doc-views'
  | 'evidence'
  | 'epochs'
  | 'stamp'
  | 'gate-status'
  | 'client-source-names'
  | 'owner-leaks'
  | 'prose-scripts';

/**
 * The usage of every other operation. It is answered before the operation starts: `check --help` used to run the
 * whole check, because an operation that did not know the flag passed over it.
 */
const USAGE_OF: Readonly<Record<Exclude<Operation, TellsItself>, string>> = {
  scan: 'scan <file-or-directory> [...]',
  check:
    'check [--fresh] [--private-names <file>]\n\nChecks the whole tree by the rules `.passport.json` declares (`rules.scan.roots` says what to scan) and writes nothing.\nIt takes a place in the line of the node; whoever asks while the same tree is being checked gets the answer of that check.\nFiles it found nothing in are not read again until they, the rules or DevKit change; `--fresh` reads all of them.',
  connect: 'connect [core|strict]',
  imports: 'imports <directory> [...]',
  policy: 'policy [biome.json] [--write]',
  'policy-profile': 'policy-profile [paths...] [--write]',
  plugins: 'plugins [output-directory]',
  'unused-deps': 'unused-deps [root]',
  'workspace-versions': 'workspace-versions [root]',
  'rule-links': 'rule-links [root]',
  about:
    'about\n\nWhether `.passport.json` says in one line what the project is, and whether GitHub says the same.\nIt asks GitHub through `gh` and changes nothing.',
  'declared-requirements': 'declared-requirements [root]',
  'reply-to': 'reply-to <task file>',
  'plan-numbers': 'plan-numbers [root] --declaration <file>',
  'requirements-index':
    'requirements-index <docx> --index <file> --pages <file> [--id-prefix <prefix>] [--trace <directory>]',
  'requirements-trace': 'requirements-trace [root] --declaration <file>',
  'stage-scope': 'stage-scope [root] --declaration <file>',
};

const USAGES: ReadonlyMap<string, string> = new Map(Object.entries(USAGE_OF));

/** The help of an operation, or `null` when the operation prints its own. */
export function usageOf(operation: string): string | null {
  const usage = USAGES.get(operation);
  return usage === undefined ? null : `Usage: devkit quality ${usage}`;
}
