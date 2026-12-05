import { randomUUID } from 'node:crypto';
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { pm2JlistCommand } from '../adapters/pm2-jlist-command.ts';
import { parsePm2DeleteFailure, parsePm2Jlist } from '../foreign-text/pm2.ts';
import { pm2CliEnvironment, pm2Home } from '../supervisor/pm2-home.ts';
import type { DesktopDevPm2Manager } from './contract.ts';
import { DesktopDevError } from './errors.ts';
import type { DesktopDevManagerDriver, ManagerStatus } from './manager.ts';

const MANAGER_TIMEOUT_MS = 120_000;
const MANAGER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_EXIT_WAIT_MS = 15_000;
const DEFAULT_EXIT_POLL_MS = 200;

/** Subset of fields read from `pm2 jlist` entries. */
export const Pm2EntrySchema = z.object({
  name: z.string(),
  pid: z.number().optional(),
  pm2_env: z.record(z.string(), z.unknown()),
});
export type Pm2Entry = z.infer<typeof Pm2EntrySchema>;

const Pm2DumpSchema = z.array(z.record(z.string(), z.unknown()));
export type Pm2DumpRow = z.infer<typeof Pm2DumpSchema>[number];

const PM2_DUMP_BASE_KEYS: readonly string[] = [
  'name',
  'namespace',
  'args',
  'autostart',
  'autorestart',
  'watch',
  'min_uptime',
  'max_restarts',
  'exp_backoff_restart_delay',
  'kill_timeout',
  'treekill',
  'instances',
  'exec_mode',
  'exec_interpreter',
  'pm_exec_path',
  'pm_cwd',
  'pm_out_log_path',
  'pm_err_log_path',
  'pm_pid_path',
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
];

const DEFAULT_PRESERVED_ENV_KEYS: readonly string[] = ['PATH'];
const DEFAULT_DUMP_BACKUP_SUFFIX = '.devkit-backup';

export interface Pm2CommandRunner {
  run(args: readonly string[]): Promise<string>;
}

export function pm2DumpFilePath(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  return path.join(pm2Home(env ? { ...env } : undefined), 'dump.pm2');
}

/** Format PM2 command failure text, classifying "not found" via the shared PM2 foreign-text parser. */
export function explainPm2Failure(
  args: readonly string[],
  stderr: string,
  home: string,
): string {
  const trimmed = stderr.trim();
  if (trimmed === '') return 'PM2 printed nothing on stderr';
  if (args[0] === 'restart' && parsePm2DeleteFailure(trimmed) === 'process-unknown') {
    return `${trimmed} (PM2 prints "not found" for restart failures including stale PIDs and recently exited owners; see ${path.join(home, 'pm2.log')})`;
  }
  return trimmed;
}

/** Execute a bounded `pm2` command using `pm2CliEnvironment`. */
export async function runPm2Command(
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<string> {
  const cliEnv = pm2CliEnvironment(options.env ? { ...options.env } : undefined);
  const [first, ...rest] = args;
  if (!first) {
    throw new DesktopDevError('DEV_MANAGER_COMMAND_FAILED', 'PM2 args must not be empty');
  }
  const outcome = await runFiniteCommand({
    argv: ['pm2', first, ...rest],
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    environment: { declared: cliEnv },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: MANAGER_MAX_OUTPUT_BYTES } },
    timeoutMs: MANAGER_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) {
    const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
    const home = pm2Home(options.env ? { ...options.env } : undefined);
    throw new DesktopDevError(
      'DEV_MANAGER_COMMAND_FAILED',
      `pm2 ${args.join(' ')} failed: ${explainPm2Failure(args, stderr, home)}`,
    );
  }
  return commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
}

/** Read PM2 entries via the shared `pm2JlistCommand` descriptor and `parsePm2Jlist` parser. */
export async function readPm2Entries(
  names: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly run?: Pm2CommandRunner;
  },
): Promise<Pm2Entry[]> {
  const cliEnv = pm2CliEnvironment(options.env ? { ...options.env } : undefined);
  const spec = pm2JlistCommand({ cwd: options.cwd, env: cliEnv });
  const stdout = options.run
    ? await options.run.run(spec.args)
    : await runPm2Command(spec.args, { cwd: spec.cwd, env: options.env });
  const rows = z.array(Pm2EntrySchema).parse(parsePm2Jlist(stdout));
  return rows.filter((row) => names.includes(row.name));
}

/** Only an online PM2 entry is restarted in place; stopped, errored, or absent entries are recreated. */
export function planPm2OwnerRestart(row: Pm2Entry | undefined): 'restart' | 'recreate' {
  return row?.pm2_env.status === 'online' ? 'restart' : 'recreate';
}

async function awaitPm2OwnerExit(
  read: () => Promise<Pm2Entry | undefined>,
  seen: Pm2Entry,
  waitMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<{ readonly row: Pm2Entry | undefined; readonly exited: boolean }> {
  const deadline = now() + waitMs;
  for (;;) {
    const row = await read();
    const unchanged = row?.pm2_env.status === 'online' && row.pid === seen.pid;
    if (!unchanged) return { row, exited: true };
    if (now() >= deadline) return { row, exited: false };
    await sleep(DEFAULT_EXIT_POLL_MS);
  }
}

async function recreatePm2Owner(
  name: string,
  configFile: string,
  row: Pm2Entry | undefined,
  commands: Pm2CommandRunner,
): Promise<void> {
  if (row !== undefined) await commands.run(['delete', name]);
  await commands.run(['start', configFile, '--only', name]);
}

export interface RestartPm2OwnerOptions {
  readonly name: string;
  readonly configFile: string;
  readonly read: () => Promise<Pm2Entry | undefined>;
  readonly commands: Pm2CommandRunner;
  readonly exitWaitMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Restart or recreate a PM2 owner entry, surviving the race where an entry read as online exits
 * just before `pm2 restart` executes.
 */
export async function restartPm2Owner(
  options: RestartPm2OwnerOptions,
): Promise<'restarted' | 'recreated'> {
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms) => sleepAbortable(ms));
  const exitWaitMs = options.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS;
  const row = await options.read();
  if (planPm2OwnerRestart(row) !== 'restart' || row === undefined) {
    await recreatePm2Owner(options.name, options.configFile, row, options.commands);
    return 'recreated';
  }
  try {
    await options.commands.run(['restart', options.name]);
    return 'restarted';
  } catch (error) {
    const left = await awaitPm2OwnerExit(options.read, row, exitWaitMs, now, sleep);
    if (!left.exited) throw error;
    if (left.row !== undefined && planPm2OwnerRestart(left.row) === 'restart') {
      await options.commands.run(['restart', options.name]);
      return 'restarted';
    }
    await recreatePm2Owner(options.name, options.configFile, left.row, options.commands);
    return 'recreated';
  }
}

export interface PersistPm2DumpOptions {
  readonly dumpFile: string;
  readonly names: readonly string[];
  readonly preservedEnvKeys?: readonly string[];
  readonly backupSuffix?: string;
  readonly rename?: (from: string, to: string) => Promise<void>;
}

/**
 * Update only `names` inside PM2's `dump.pm2` while leaving every foreign project's entry
 * untouched. Preserves only `preservedEnvKeys` (default `['PATH']`) inside `env` and writes
 * atomically with mode `0o600`.
 */
export async function persistPm2Dump(
  rows: readonly Pm2Entry[],
  options: PersistPm2DumpOptions,
): Promise<void> {
  const preservedEnvKeys = options.preservedEnvKeys ?? DEFAULT_PRESERVED_ENV_KEYS;
  const backupSuffix = options.backupSuffix ?? DEFAULT_DUMP_BACKUP_SUFFIX;
  const existingText = await readTextOrNull(options.dumpFile);
  const existing =
    existingText === null ? [] : Pm2DumpSchema.parse(parseJsonOrNull(existingText));
  const keep = existing.filter((row) => !options.names.includes(String(row.name)));
  const own: Pm2DumpRow[] = rows
    .filter((row) => options.names.includes(row.name) && row.pm2_env.status === 'online')
    .map((row) => {
      const line: Record<string, unknown> = { name: row.name };
      for (const key of PM2_DUMP_BASE_KEYS) {
        if (row.pm2_env[key] !== undefined) line[key] = row.pm2_env[key];
      }
      const envEntries: Record<string, unknown> = {};
      for (const key of preservedEnvKeys) {
        if (row.pm2_env[key] !== undefined) envEntries[key] = row.pm2_env[key];
      }
      line.env = envEntries;
      line.status = 'online';
      return line;
    });
  if (existingText !== null) {
    const backupFile = `${options.dumpFile}${backupSuffix}`;
    const backupTemporary = `${backupFile}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFileExactMode(backupTemporary, existingText, { mode: 0o600 });
      await rename(backupTemporary, backupFile);
    } catch (error) {
      // tolerates: best-effort removal of orphaned temporary PM2 dump backup after write or rename failure.
      await rm(backupTemporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  const renameFile = options.rename ?? rename;
  const temporary = `${options.dumpFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFileExactMode(temporary, JSON.stringify([...keep, ...own], null, 2), {
      mode: 0o600,
    });
    await renameFile(temporary, options.dumpFile);
  } catch (error) {
    // tolerates: best-effort removal of orphaned temporary PM2 dump after write or rename failure.
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Whether PM2's live online state for `name` disagrees with the saved `dump.pm2`. */
export async function pm2DumpDrifts(
  rows: readonly Pm2Entry[],
  dumpFile: string,
  name: string,
): Promise<boolean> {
  const text = await readTextOrNull(dumpFile);
  const saved = text === null ? [] : Pm2DumpSchema.parse(parseJsonOrNull(text));
  const live = rows.some((row) => row.name === name && row.pm2_env.status === 'online');
  const kept = saved.some((row) => row.name === name && row.status === 'online');
  return live !== kept;
}

/** Format a concise operator status line for a PM2 owner entry. */
export function describePm2Entry(row: Pm2Entry | undefined, drift: boolean): string {
  const base = row
    ? `${row.name} ${String(row.pm2_env.status)} (${[
        row.pid ? `pid ${row.pid}` : null,
        `restarts ${String(row.pm2_env.restart_time ?? 0)}`,
      ]
        .filter((part): part is string => part !== null)
        .join(
          ', ',
        )})${row.pm2_env.status === 'online' ? '' : ' — restart recreates the entry'}`
    : 'down';
  return drift ? `${base}; dump differs (persist to keep this state)` : base;
}

export function createPm2ManagerDriver(
  manager: DesktopDevPm2Manager,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly commands?: Pm2CommandRunner;
    readonly dumpFile?: string;
  },
): DesktopDevManagerDriver {
  const dumpFile = options.dumpFile ?? pm2DumpFilePath(options.env);
  const commands: Pm2CommandRunner = options.commands ?? {
    run: (args) => runPm2Command(args, { cwd: options.cwd, env: options.env }),
  };
  const readOwn = async (): Promise<Pm2Entry[]> =>
    readPm2Entries([manager.name], {
      cwd: options.cwd,
      env: options.env,
      run: commands,
    });
  return {
    kind: 'pm2',
    name: manager.name,
    async status(): Promise<ManagerStatus> {
      const rows = await readOwn();
      const row = rows.find((entry) => entry.name === manager.name);
      const drift = await pm2DumpDrifts(rows, dumpFile, manager.name);
      const rawErrLogPath = row?.pm2_env.pm_err_log_path;
      const errLogPath =
        typeof rawErrLogPath === 'string' && rawErrLogPath.length > 0
          ? rawErrLogPath
          : null;
      return {
        kind: 'pm2',
        online: row?.pm2_env.status === 'online',
        pid: row?.pid ?? null,
        summary: describePm2Entry(row, drift),
        errLogPath,
        entryPresent: row !== undefined,
      };
    },
    restart(): Promise<'restarted' | 'recreated'> {
      return restartPm2Owner({
        name: manager.name,
        configFile: manager.configFile,
        read: async () => (await readOwn()).find((entry) => entry.name === manager.name),
        commands,
      });
    },
    async stop(): Promise<void> {
      const row = (await readOwn()).find((entry) => entry.name === manager.name);
      if (row !== undefined) await commands.run(['delete', manager.name]);
    },
    async persist(): Promise<void> {
      await persistPm2Dump(await readOwn(), {
        dumpFile,
        names: [manager.name],
        ...(manager.preservedEnvKeys === undefined
          ? {}
          : { preservedEnvKeys: manager.preservedEnvKeys }),
        ...(manager.dumpBackupSuffix === undefined
          ? {}
          : { backupSuffix: manager.dumpBackupSuffix }),
      });
    },
  };
}
