import path from 'node:path';
import { runStageCommand } from '../engine/command.ts';
import { listProcessColumns } from '../node/update/process-table.ts';
import { launchctlCapture } from '../supervisor/launchctl-stage.ts';
import {
  DEV_STAND_LAUNCHD_LABEL_PREFIX,
  QUICK_RUN_LAUNCHD_LABEL_PREFIX,
} from '../supervisor/launchd-labels.ts';

/** The names that say nothing about whose process it is. */
const RUNTIMES = new Set(['bun', 'bunx', 'node']);

/** From this length on Activity Monitor does not take the name from the kernel. */
const SHOWN_BY_COMMAND_FROM = 15;

/**
 * The name a person sees. `ps` and the kernel name a process after its file, and so does Activity
 * Monitor for a short name. For a longer one it shows the last part of `argv[0]` when that is a full
 * path: measured on macOS 27.2 over 497 processes, all but 14 that rewrite their own title.
 */
function shownName(program: string, command: string): string {
  const started = command.split(/\s+/)[0] ?? '';
  return program.length >= SHOWN_BY_COMMAND_FROM && path.isAbsolute(started)
    ? path.basename(started)
    : program;
}

export type UnnamedReason = 'started-before-naming' | 'full-path' | 'path-reset';

export interface UnnamedProcess {
  /** The job as `launchctl` lists it. */
  label: string;
  pid: number;
  program: string;
  command: string;
  /** The parent process. A wrapper script that ended with `exec` is not seen: it became this one. */
  startedBy: string;
  reason: UnnamedReason;
  /** How many unnamed processes run below it: they have their name from it. */
  below: number;
}

export interface UnnamedProcesses {
  jobs: number;
  processes: UnnamedProcess[];
}

interface Row {
  pid: number;
  parent: number;
  program: string;
  command: string;
}

function rowsOf(programs: string, commands: string): Map<number, Row> {
  const lines = new Map(
    [...commands.matchAll(/^\s*(\d+)\s+(\S.*)$/gm)].map((match) => [
      Number(match[1]),
      match[2] ?? '',
    ]),
  );
  return new Map(
    [...programs.matchAll(/^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/gm)].map((match) => {
      const pid = Number(match[1]);
      const command = lines.get(pid) ?? '';
      return [
        pid,
        {
          pid,
          parent: Number(match[2]),
          program: shownName(match[3] ?? '', command),
          command,
        },
      ];
    }),
  );
}

async function listJobs(): Promise<string> {
  const listed = await runStageCommand(launchctlCapture(['list']));
  if (listed.exitCode !== 0) throw new Error('launchctl list exited non-zero');
  return listed.stdout;
}

/** Why a process got no name, from its place in the job and how its command was written. */
function reasonOf(row: Row, first: boolean): UnnamedReason {
  if (first) return 'started-before-naming';
  return path.isAbsolute(row.command.split(/\s+/)[0] ?? '') ? 'full-path' : 'path-reset';
}

/**
 * The processes of `devkit dev` and `devkit process` that macOS still shows as `bun` or `node`, each
 * with the reason. Only the first unnamed process of a branch is listed: what it started has the name
 * from it. The path of the file is not asked: for a hard link the system answers with any of its paths.
 */
export async function findUnnamedProcesses(
  read: {
    platform?: NodeJS.Platform;
    jobs?: () => Promise<string>;
    columns?: (columns: string) => Promise<string>;
  } = {},
): Promise<UnnamedProcesses | null> {
  if ((read.platform ?? process.platform) !== 'darwin') return null;
  const columns = read.columns ?? listProcessColumns;
  const jobs = [...(await (read.jobs ?? listJobs)()).matchAll(/^(\d+)\t\S+\t(\S+)$/gm)]
    .map((match) => ({ pid: Number(match[1]), label: match[2] ?? '' }))
    .filter(({ label }) =>
      [DEV_STAND_LAUNCHD_LABEL_PREFIX, QUICK_RUN_LAUNCHD_LABEL_PREFIX].some((prefix) =>
        label.startsWith(prefix),
      ),
    );
  const rows = rowsOf(await columns('pid=,ppid=,ucomm='), await columns('pid=,args='));
  const below = Map.groupBy(rows.values(), (row) => row.parent);
  const processes: UnnamedProcess[] = [];
  const count = (row: Row): number =>
    (below.get(row.pid) ?? []).reduce(
      (total, child) => total + (RUNTIMES.has(child.program) ? 1 : 0) + count(child),
      0,
    );
  for (const job of jobs) {
    const visit = (row: Row) => {
      const above = rows.get(row.parent);
      if (row.pid !== job.pid && RUNTIMES.has(row.program)) {
        processes.push({
          label: job.label,
          pid: row.pid,
          program: row.program,
          command: row.command,
          startedBy: above?.command ?? '',
          reason: reasonOf(row, row.parent === job.pid),
          below: count(row),
        });
        return;
      }
      for (const child of below.get(row.pid) ?? []) visit(child);
    };
    const leader = rows.get(job.pid);
    if (leader) visit(leader);
  }
  return { jobs: jobs.length, processes };
}

const WHAT_TO_DO: Readonly<Record<UnnamedReason, string>> = {
  'started-before-naming':
    'started without a name: restart the job; its log says why if it stays so',
  'full-path':
    'started by the full path of the runtime, by the parent or by a wrapper script between them: write `bun` or `node` where that path stands. A name of at most 14 characters, `-node` included, is shown either way: a role of a stand sets one with `processName`',
  'path-reset':
    'started where PATH was replaced (a login shell, an own PATH): keep the PATH of the job',
};

export function describeUnnamedProcesses(found: UnnamedProcesses | null): string {
  if (found === null) return 'Only macOS names processes after their job.';
  if (found.processes.length === 0)
    return `✓ every process of ${found.jobs} development jobs carries the name of its job`;
  return found.processes
    .flatMap((one) => [
      `✗ ${one.label}: ${one.program} (pid ${one.pid})${one.below > 0 ? ` and ${one.below} below it` : ''}`,
      `    ${WHAT_TO_DO[one.reason]}`,
      `    command: ${one.command}`,
      `    parent: ${one.startedBy}`,
    ])
    .join('\n');
}
