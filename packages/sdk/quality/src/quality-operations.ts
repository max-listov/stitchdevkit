/**
 * What `devkit quality <operation>` may be, in the order the usage line names them.
 *
 * The names stand apart from the code that runs them: the installed `devkit` of a machine knows them
 * without the parser of a project, whose native part that program does not carry.
 */
export const QUALITY_COMMANDS = [
  'scan',
  'check',
  'connect',
  'imports',
  'policy',
  'policy-profile',
  'plugins',
  'unused-deps',
  'workspace-versions',
  'rule-links',
  'about',
  'backlog',
  'doc-blocks',
  'doc-views',
  'evidence',
  'epochs',
  'declared-requirements',
  'reply-to',
  'stamp',
  'plan-numbers',
  'requirements-index',
  'requirements-trace',
  'stage-scope',
  'gate-status',
  'client-source-names',
  'owner-leaks',
  'prose-scripts',
] as const;

/** `test` runs apart from the others: its arguments after `--` belong to `bun test`. */
export const QUALITY_OPERATIONS: ReadonlySet<string> = new Set([
  ...QUALITY_COMMANDS,
  'test',
]);
