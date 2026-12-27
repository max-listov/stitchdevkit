const EPOCH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--subject',
  '--cadence',
  '--confirm',
  '--participant',
  '--project',
]);

const REPOSITORY_EPOCH_SUBCOMMANDS: ReadonlySet<string> = new Set(['due', 'init']);

export function isEpochHelpArgs(args: readonly string[]): boolean {
  for (const token of args) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return args[0] === 'help';
}

/** Whether `args` (`['epoch', ...]`) invokes a repository-local epoch command or help request that never contacts a node. */
export function isRepositoryEpochArgs(args: readonly string[]): boolean {
  if (args[0] !== 'epoch') return false;
  if (isEpochHelpArgs(args.slice(1))) return true;
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (!token) continue;
    if (token === '--') {
      const next = args[i + 1];
      return next !== undefined && REPOSITORY_EPOCH_SUBCOMMANDS.has(next);
    }
    if (EPOCH_VALUE_FLAGS.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return REPOSITORY_EPOCH_SUBCOMMANDS.has(token);
  }
  return false;
}
