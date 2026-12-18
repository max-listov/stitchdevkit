import { stat } from 'node:fs/promises';
import os from 'node:os';
import {
  ambientEnvironmentWithoutInspector,
  currentProcessEnvironment,
} from '../../../../src/command.ts';
import { commandText, runFiniteCommand } from '../../../../src/index.ts';
import { lookupPosixPasswd } from '../../system/os-identity.ts';
import { DevStandError } from './errors.ts';

/** The account a wake command runs as, when it is not the caller's: its name and its home. */
interface WakeAccount {
  readonly name: string;
  readonly home: string;
}

/**
 * The command a wake runs, as the owner of the project root when root wakes a tree someone else
 * owns. A dependency install run as root leaves root's files in that account's tree, which the
 * account's own next install, build or editor then cannot replace; so root hands the command to the
 * owner, with the owner's home, as the node gate hands its stages to the gate account.
 */
export async function wakeCommandArgv(
  input: { argv: readonly string[]; cwd: string },
  host: {
    uid?: number;
    ownerOf?: (directory: string) => Promise<number>;
    accountOf?: (uid: number) => Promise<WakeAccount>;
    callerHome?: string;
    path?: string;
  } = {},
): Promise<string[]> {
  const caller = host.uid ?? process.getuid?.() ?? 0;
  if (caller !== 0) return [...input.argv];
  const owner = await (
    host.ownerOf ?? (async (directory) => (await stat(directory)).uid)
  )(input.cwd);
  if (owner === 0) return [...input.argv];
  const account = await (host.accountOf ?? lookupPosixPasswd)(owner);
  const callerHome = host.callerHome ?? os.homedir();
  /* Root's places are not the owner's: its home on PATH, its Bun and its caches are dropped, so the
     install fills the owner's own Bun cache instead of downloading into the tree. */
  const ownPath = (host.path ?? currentProcessEnvironment().PATH ?? '')
    .split(':')
    .filter(
      (entry) =>
        entry !== '' && entry !== callerHome && !entry.startsWith(`${callerHome}/`),
    )
    .join(':');
  return [
    'runuser',
    '-u',
    account.name,
    '--',
    'env',
    ...ROOT_PLACES.flatMap((name) => ['-u', name]),
    `HOME=${account.home}`,
    `USER=${account.name}`,
    `LOGNAME=${account.name}`,
    `PATH=${ownPath}`,
    ...input.argv,
  ];
}

/** The variables that name the caller's own directories, which an install as the owner must not use. */
const ROOT_PLACES: readonly string[] = [
  'BUN_INSTALL',
  'BUN_INSTALL_CACHE_DIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'TMPDIR',
];

/** Runs one declared wake command (install or build) in the project root, refusing a failure by name. */
export async function runDeclaredWakeCommand(input: {
  label: string;
  argv: readonly string[];
  cwd: string;
  timeoutMs: number;
}): Promise<void> {
  if (input.argv.length === 0) {
    throw new DevStandError(
      'wake-command-failed',
      `wake ${input.label} command is empty`,
    );
  }
  const [executable, ...args] = await wakeCommandArgv(input);
  if (executable === undefined) {
    throw new DevStandError(
      'wake-command-failed',
      `wake ${input.label} command is empty`,
    );
  }
  const result = await runFiniteCommand({
    argv: [executable, ...args],
    cwd: input.cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 262_144 } },
    timeoutMs: input.timeoutMs,
  });
  if (result.exitCode !== 0) {
    const detail =
      commandText(result, 'stderr', { trim: true }) ||
      commandText(result, 'stdout', { trim: true }) ||
      'no output';
    throw new DevStandError(
      'wake-command-failed',
      `wake ${input.label} exited ${result.exitCode ?? 'signal'}: ${detail.slice(0, 400)}`,
    );
  }
}
