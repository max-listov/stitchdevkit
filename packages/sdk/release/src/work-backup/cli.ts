import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { describeMachineProjects } from '../../../quality/src/project/machine.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { accountFolders } from '../../../src/devkit-folders.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { readNodeSettings } from '../node/settings/node-settings.ts';
import { readNodeQueue } from '../run/node-queue.ts';
import { awakeSeconds } from './awake.ts';
import type { DevkitBackupOutput, WorkBackupSetting } from './contract.ts';
import {
  DEFAULT_AWAKE_HOURS,
  DEFAULT_HOURS,
  judgeFreshness,
  watchChecks,
} from './freshness.ts';
import { withBackupLock } from './lock.ts';
import { WorkBackupRefusal } from './refusal.ts';
import { prune } from './repository.ts';
import { openedIndex, restoreSnapshot } from './restore.ts';
import { recipientOf } from './seal.ts';
import { takeSnapshot } from './snapshot.ts';
import { readStatus } from './status.ts';

export const BACKUP_USAGE = [
  'Usage: devkit backup <snapshot|restore|list|prune|check|watch> [options] [--json]',
  '',
  'An encrypted copy of the work of this machine that is published nowhere: changed files, commits and',
  'stashes no remote has, and folders without a repository. Nothing in the projects is changed.',
  '',
  '  snapshot [--plan] [--now]   Copy what changed since the last one (--plan: say what would be copied;',
  '                              --now: do not wait for a heavy run to end).',
  '  restore <empty folder>      Write a copy out and compare every file with its digest.',
  '          [--snapshot <id>] [--folder <name>] [--from <store> --key <file>]',
  '  list    [--from <store> --key <file>]',
  '                              The copies there are.',
  '  prune                       Remove what time or the limit no longer keeps.',
  '  check   [--hours <n>] [--awake-hours <n>]',
  `                              Exit 1 when this machine was awake for ${DEFAULT_AWAKE_HOURS} hours since the last whole copy,`,
  '                              or with --hours when the copy is older than that.',
  '  watch   [--hours <n>]       Print the checks for the observers of both machines; the one beside the store',
  `                              allows ${DEFAULT_HOURS} hours.`,
  '',
  'The machine names the store and the key in its setting work-backup.',
].join('\n');

class BackupUsageError extends Error {}

interface BackupCliIo {
  readonly cwd: string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const OPTIONS = {
  plan: { type: 'boolean', default: false },
  now: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  snapshot: { type: 'string' },
  folder: { type: 'string' },
  from: { type: 'string' },
  key: { type: 'string' },
  hours: { type: 'string' },
  'awake-hours': { type: 'string', default: String(DEFAULT_AWAKE_HOURS) },
} as const;

/** What each operation takes; anything else is a mistake and not ignored. */
const TAKES: Readonly<Record<string, readonly string[]>> = {
  snapshot: ['plan', 'now'],
  restore: ['snapshot', 'folder', 'from', 'key'],
  list: ['from', 'key'],
  prune: [],
  check: ['hours', 'awake-hours'],
  watch: ['hours'],
};

function readArguments(args: readonly string[]) {
  try {
    return parseArgs({
      args: [...args],
      allowPositionals: true,
      tokens: true,
      options: OPTIONS,
    });
  } catch (error) {
    throw new BackupUsageError(error instanceof Error ? error.message : String(error));
  }
}

function hoursOf(value: string, name: string): number {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0)
    throw new BackupUsageError(`--${name} takes a number of hours`);
  return hours;
}

async function machineSettings(): Promise<{
  setting: WorkBackupSetting | undefined;
  leaveOut: Readonly<Record<string, string>>;
}> {
  const directory = path.dirname(await resolveHostAppsProfileFile({}));
  return readNodeSettings(directory, (all) => ({
    setting: all['work-backup'],
    leaveOut: all['work-backup-leave-out'],
  }));
}

function requiredSetting(setting: WorkBackupSetting | undefined): WorkBackupSetting {
  if (setting === undefined)
    throw new WorkBackupRefusal(
      'work-backup-not-set',
      'this machine names no store; name it with `devkit settings work-backup --value \'{"store":"<ssh alias>:/<folder>","key":"<age identity file>"}\' --why "<reason>"`',
    );
  return setting;
}

async function projectsRoot(cwd: string): Promise<string> {
  const projects = await describeMachineProjects({ near: [cwd] });
  /* A folder guessed from where the command was started would differ from one start to the next. */
  if (projects.status !== 'found' || projects.source !== 'declared')
    throw new WorkBackupRefusal(
      'work-backup-no-projects-folder',
      'this machine does not name the folder of its projects; name it with `devkit projects folder <directory>`',
    );
  return projects.folder;
}

async function heavyRunHolds(): Promise<boolean> {
  const queue = await readNodeQueue();
  return queue.status === 'ok' && queue.holders.length > 0;
}

const size = (bytes: number): string =>
  bytes < 1024 ** 3
    ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
    : `${(bytes / 1024 ** 3).toFixed(2)} GB`;

function describe(answer: DevkitBackupOutput): string[] {
  switch (answer.schema) {
    case 'work-backup-saved/v1': {
      if (answer.outcome === 'postponed') return [`postponed: ${answer.said}`];
      const { folders, files, bytes } = answer.copied;
      const about = `${files} files, ${size(bytes)}, in ${folders} folders`;
      const secrets = answer.leftOut.filter(({ why }) => why === 'secret').length;
      return [
        answer.outcome === 'planned'
          ? `would be copied: ${about}`
          : `${answer.outcome}: ${answer.snapshot}, ${about}; ${size(answer.added.bytes)} added, the store holds ${size(answer.storeBytes ?? 0)}`,
        ...(answer.said === null ? [] : [answer.said]),
        ...(secrets === 0
          ? []
          : [`secrets left out by their name: ${secrets} (--json names them)`]),
        ...answer.leftOut
          .filter(({ why }) => why !== 'secret')
          .map(({ path: file, detail }) => `left out: ${file}: ${detail}`),
        ...answer.unread.map(({ path: file, why }) => `NOT COPIED: ${file}: ${why}`),
      ];
    }
    case 'work-backup-restored/v1':
      return [
        `restored: ${answer.snapshot} of ${answer.at}, ${answer.copied.files} files, ${size(answer.copied.bytes)}, every digest compared, in ${answer.into}`,
        ...answer.withCommits.map(
          (name) =>
            `${name} has unpublished commits: .work-backup/${name}/commits.bundle`,
        ),
      ];
    case 'work-backup-pruned/v1':
      return [
        `removed ${answer.removed.length}, kept ${answer.kept}; the store holds ${size(answer.storeBytes)}, ${size(answer.freeBytes)} are free`,
      ];
    case 'work-backup-check/v1':
      return [
        `${answer.ok ? '✓' : '✗'} ${answer.message}`,
        ...(answer.lastTry === null ? [] : [`the last try: ${answer.lastTry}`]),
      ];
    case 'work-backup-list/v1':
      return answer.snapshots.map(
        ({ id, at, whole }) => `${id}  ${at}${whole ? '' : '  not whole'}`,
      );
    case 'work-backup-watch/v1':
      return [JSON.stringify(answer, null, 2)];
  }
}

async function pruneStore(
  setting: WorkBackupSetting,
  stateFolder: string,
): Promise<DevkitBackupOutput> {
  return await withBackupLock(stateFolder, () =>
    withRunScratch({ prefix: 'devkit-work-backup' }, async ({ root }) => {
      const { store, index } = await openedIndex(setting, root);
      const recipient = await recipientOf(setting.key);
      const pruned = await prune(
        { store, setting, recipient, scratch: root },
        index,
        new Date(),
      );
      return {
        schema: 'work-backup-pruned/v1',
        removed: [...pruned.removed],
        kept: pruned.index.snapshots.length,
        storeBytes: pruned.space.usedBytes,
        freeBytes: pruned.space.freeBytes,
      };
    }),
  );
}

async function answerFor(
  verb: string,
  { values, positionals }: ReturnType<typeof readArguments>,
  io: BackupCliIo,
): Promise<DevkitBackupOutput> {
  const [, folder, ...more] = positionals;
  if (more.length > 0 || (folder !== undefined && verb !== 'restore'))
    throw new BackupUsageError(`unexpected "${[folder, ...more].join(' ')}"`);
  const { setting, leaveOut } = await machineSettings();
  const stateFolder = accountFolders(homedir()).state;
  const named = () => ({
    store: values.from ?? requiredSetting(setting).store,
    key:
      values.key === undefined
        ? requiredSetting(setting).key
        : path.resolve(io.cwd, values.key),
  });
  switch (verb) {
    case 'snapshot':
      return await takeSnapshot({
        setting: requiredSetting(setting),
        leaveOut,
        root: await projectsRoot(io.cwd),
        stateFolder,
        plan: values.plan,
        ...(values.now ? {} : { busy: heavyRunHolds }),
      });
    case 'restore':
      if (folder === undefined)
        throw new BackupUsageError('restore needs an empty folder');
      return await restoreSnapshot({
        ...named(),
        into: path.resolve(io.cwd, folder),
        snapshot: values.snapshot,
        folder: values.folder,
      });
    case 'list':
      return await withRunScratch({ prefix: 'devkit-work-backup' }, async ({ root }) => {
        const { store, index } = await openedIndex(named(), root);
        return {
          schema: 'work-backup-list/v1',
          store: store.name,
          snapshots: index.snapshots.map(({ id, at, whole }) => ({ id, at, whole })),
        };
      });
    case 'prune':
      return await pruneStore(requiredSetting(setting), stateFolder);
    case 'check':
      return judgeFreshness({
        status: await readStatus(stateFolder),
        store: requiredSetting(setting).store,
        now: new Date(),
        awake: await awakeSeconds(),
        hours: values.hours === undefined ? undefined : hoursOf(values.hours, 'hours'),
        awakeHours: hoursOf(values['awake-hours'], 'awake-hours'),
      });
    default: {
      const { store } = requiredSetting(setting);
      return watchChecks({
        machine: hostname(),
        storeFolder: store.slice(store.indexOf('/')),
        command: Bun.which('devkit') ?? 'devkit',
        hours:
          values.hours === undefined ? DEFAULT_HOURS : hoursOf(values.hours, 'hours'),
      });
    }
  }
}

/** What the exit code says: the copy is whole, or the last one is fresh. */
function exitOf(answer: DevkitBackupOutput): number {
  if (answer.schema === 'work-backup-check/v1') return answer.ok ? 0 : 1;
  if (answer.schema === 'work-backup-saved/v1')
    return answer.outcome === 'incomplete' || answer.unread.length > 0 ? 1 : 0;
  return 0;
}

/** `devkit backup`: the unpublished work of a machine, closed for one key and kept on another machine. */
export async function runBackupCli(
  args: readonly string[],
  io: BackupCliIo,
): Promise<number> {
  try {
    const given = readArguments(args);
    const [verb] = given.positionals;
    if (given.values.help || verb === undefined || verb === 'help') {
      io.out(BACKUP_USAGE);
      return 0;
    }
    const takes = TAKES[verb];
    if (takes === undefined) throw new BackupUsageError(`there is no "${verb}"`);
    for (const token of given.tokens)
      if (token.kind === 'option' && token.name !== 'json' && !takes.includes(token.name))
        throw new BackupUsageError(`${verb} takes no --${token.name}`);
    const answer = await answerFor(verb, given, io);
    if (given.values.json) io.out(JSON.stringify(answer, null, 2));
    else for (const line of describe(answer)) io.out(line);
    return exitOf(answer);
  } catch (error) {
    if (error instanceof BackupUsageError) {
      io.err(`${error.message}\n${BACKUP_USAGE}`);
      return 64;
    }
    io.err(
      error instanceof CodedError || error instanceof Error
        ? error.message
        : String(error),
    );
    return 1;
  }
}
