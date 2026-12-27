import { realpathSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  type CommandEnvironment,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { lstatOrNull, readdirOrEmpty, statOrNull } from '../../../src/fs-presence.ts';
import {
  isProcessNamesDirectory,
  PROCESS_NAME_LIMIT,
  PROCESS_NAMES_PLACE,
  programNameOf,
} from '../../../src/process-names.ts';
import { NAME_RUNTIMES_OPTION } from '../host-apps/macos-bundle/launcher-names.ts';
import { devkitBundlePaths } from '../host-apps/macos-bundle/paths.ts';
import { listProcessColumns } from '../node/update/process-table.ts';
import { passportProjectOf } from '../product/passport-project.ts';

/*
 * The names of the commands of `devkit run` on macOS, and the end of every name. A job of launchd is
 * named by the launcher that starts it; a run is started from a terminal, so it asks the same
 * launcher for the runtimes under its name and puts them first on the `PATH` of its command. They
 * stay for the next run of that name.
 */

const NAME_TIMEOUT_MS = 10_000;
const RUN_OWNER_PREFIX = 'run.';
/** A name no run asked for this long is removed; a run can wait hours before its next program. */
const RUN_NAME_KEPT_MS = 24 * 60 * 60_000;
/** The kernel keeps at least this many characters of a program name in every listing. */
const LISTED_NAME_CHARACTERS = 15;

type Environment = Readonly<Record<string, string | undefined>>;

/** What a test replaces; the defaults are this machine. */
export interface ProcessNameHost {
  platform?: NodeJS.Platform;
  home?: string;
  launcher?: string;
  /** The names of the running programs, one a line, as the kernel keeps them. */
  listNames?: () => Promise<string>;
  now?: number;
}

/**
 * `<project>-<label>` as one word of at most the characters macOS shows. A longer one ends in four
 * characters of its digest: labels that differ only in the end that is cut would otherwise be one name
 * and one directory. It leaves room for the `-node` that Node gets.
 */
export function runProcessName(label: string, project: string | null): string {
  const word = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9._]+/g, '-')
      .replace(/^[-._]+|[-._]+$/g, '');
  const own = word(label) || 'run';
  const owner = word(project ?? '');
  const whole =
    owner === '' || own === owner || own.startsWith(`${owner}-`)
      ? own
      : `${owner}-${own}`;
  if (whole.length <= PROCESS_NAME_LIMIT) return whole;
  const end = `-${sha256Hex(whole).slice(0, 4)}`;
  const kept = PROCESS_NAME_LIMIT - '-node'.length - end.length;
  return `${whole.slice(0, kept).replace(/[-._]+$/, '')}${end}`;
}

const listRunningNames = () => listProcessColumns('ucomm=');

/** Whether a program runs under one of the names an owner holds. A cut name counts as its own. */
async function isInUse(directory: string, running: readonly string[]): Promise<boolean> {
  const names: string[] = [];
  /* A link beside the file is called `bun`, as every program that has nothing to do with it. */
  for (const home of ['bun', 'node/bin'])
    for (const name of await readdirOrEmpty(path.join(directory, home)))
      if ((await lstatOrNull(path.join(directory, home, name)))?.isFile())
        names.push(name);
  return running.some((program) =>
    names.some((name) =>
      program.length < LISTED_NAME_CHARACTERS
        ? name === program
        : name.startsWith(program),
    ),
  );
}

const lines = (listing: string) =>
  listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/**
 * Remove the names nobody starts under any more: of a job whose plist is gone, and of a run that was
 * not started for a day. While a program still runs under a name its file stays, because that
 * program finds itself by it.
 */
export async function sweepProcessNames(
  input: ProcessNameHost & { agentsDirectory: string },
): Promise<string[]> {
  const root = path.join(input.home ?? homedir(), PROCESS_NAMES_PLACE);
  const ended: string[] = [];
  for (const owner of await readdirOrEmpty(root)) {
    const wanted = owner.startsWith(RUN_OWNER_PREFIX)
      ? await statOrNull(path.join(root, owner)).then(
          (used) =>
            used !== null && used.mtimeMs > (input.now ?? Date.now()) - RUN_NAME_KEPT_MS,
        )
      : (await statOrNull(path.join(input.agentsDirectory, `${owner}.plist`))) !== null;
    if (!wanted) ended.push(owner);
  }
  return removeUnused(root, ended, input.listNames);
}

/** Remove the names of these owners, except where a program still runs under one. */
async function removeUnused(
  root: string,
  owners: readonly string[],
  listNames: () => Promise<string> = listRunningNames,
): Promise<string[]> {
  if (owners.length === 0) return [];
  const running = lines(await listNames());
  const removed: string[] = [];
  for (const owner of owners) {
    const directory = path.join(root, owner);
    if (await isInUse(directory, running)) continue;
    await rm(directory, { recursive: true, force: true });
    removed.push(owner);
  }
  return removed;
}

/** Remove the names of jobs that were just removed with their plist. */
export async function removeJobNames(
  labels: readonly string[],
  host: ProcessNameHost,
): Promise<void> {
  const root = path.join(host.home ?? homedir(), PROCESS_NAMES_PLACE);
  try {
    const present = new Set(await readdirOrEmpty(root));
    await removeUnused(
      root,
      labels.filter((label) => present.has(label)),
      host.listNames,
    );
  } catch {
    // tolerates: the job is gone, and the next update removes the names it left.
  }
}

/**
 * The environment in which `bun` and `node` carry the name of the run. On another system, and on a Mac
 * without the StitchDevKit service, it is the caller's. A name that cannot be given
 * is said and does not stop the run.
 */
export async function runNamedEnvironment(input: {
  label: string;
  projectId?: string | null;
  environment: Environment;
  report: (line: string) => void;
  host?: ProcessNameHost;
}): Promise<Environment> {
  const host = input.host ?? {};
  if ((host.platform ?? process.platform) !== 'darwin') return input.environment;
  const home = host.home ?? homedir();
  const launcher = host.launcher ?? devkitBundlePaths(home).executablePath;
  if ((await statOrNull(launcher)) === null) return input.environment;
  const searched = input.environment.PATH ?? '/usr/bin:/bin';
  try {
    const name = runProcessName(
      input.label,
      input.projectId ?? (await passportProjectOf(process.cwd())),
    );
    const directory = path.join(home, PROCESS_NAMES_PLACE, `${RUN_OWNER_PREFIX}${name}`);
    const made = await runFiniteCommand({
      argv: [launcher, NAME_RUNTIMES_OPTION, directory, name],
      environment: { declared: { PATH: searched } },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 16_384 } },
      timeoutMs: NAME_TIMEOUT_MS,
    });
    const said = commandText(made, 'stderr', { trim: true, invalid: 'replace' });
    if (said !== '') input.report(`→ ${said.split('\n')[0]}`);
    const links = path.join(directory, 'path');
    if (made.exitCode !== 0 || (await readdirOrEmpty(links)).length === 0)
      return input.environment;
    return { ...input.environment, PATH: `${links}:${searched}` };
  } catch (error) {
    // tolerates: a name is no reason not to run; the command is shown as its runtime.
    input.report(
      `→ the run is not named: ${error instanceof Error ? error.message : String(error)}`,
    );
    return input.environment;
  }
}

/**
 * A command that names its runtime by the full path, as a script that starts itself again does with
 * `process.execPath`, started under the name of the run: the named file itself and not the link `bun` to
 * it on `PATH`, because Activity Monitor shows a long name by the last part of the path it was started by.
 */
export function underRunName(
  argv: readonly [string, ...string[]],
  environment: CommandEnvironment,
): readonly [string, ...string[]] {
  const searched = environment === 'ambient' ? Bun.env.PATH : environment.declared.PATH;
  const links = searched?.split(':')[0] ?? '';
  if (!isProcessNamesDirectory(links)) return argv;
  const at = argv.findIndex(
    (word, index) => !(index === 0 && word === '/usr/bin/env') && !/^\w+=/.test(word),
  );
  const program = argv[at];
  if (program === undefined || !path.isAbsolute(program)) return argv;
  const link = path.join(links, programNameOf(program));
  const [own, named] = [program, link].map((file) =>
    statSync(file, { throwIfNoEntry: false }),
  );
  /* The clone has the size and the time of the runtime it was made from. */
  if (!own || !named || own.size !== named.size || own.mtimeMs !== named.mtimeMs)
    return argv;
  const [head, ...rest] = argv.with(at, realpathSync(link));
  return head === undefined ? argv : [head, ...rest];
}
