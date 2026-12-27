import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { isLaunchdStartingState, parseLaunchctlPrint } from 'stitchkit/service-host';
import { z } from 'zod';
import { commandText } from '../../../src/command.ts';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import {
  DEV_STAND_LAUNCHD_LABEL_PREFIX,
  QUICK_RUN_LAUNCHD_LABEL_PREFIX,
} from './launchd-labels.ts';
import {
  type LaunchctlRunner,
  loadAndStartLaunchdAgent,
  requireLaunchctlZero,
  stopLaunchdAgent,
} from './launchd-managed-agent.ts';
import {
  inspectLaunchdAgent,
  type LaunchdAgentInspection,
  queryLaunchdDisabledMap,
  waitForLaunchdStartSettlement,
} from './launchd-managed-inspect.ts';
import {
  parseLaunchdDevStandOwnership,
  parseLaunchdQuickRunOwnership,
} from './launchd-managed-ownership.ts';
import type { ManagedLaunchdLauncher } from './launchd-managed-plist.ts';
import {
  type ReadProgramFiles,
  runsFromReplacedLauncher,
} from './launchd-replaced-launcher.ts';
import { signOwnedLaunchdPlist } from './launchd-signed-launcher.ts';

/** The first DevKit that starts jobs through the bundle at its present place. */
const FIRST_VERSION_AT_THIS_PLACE = '0.330.0-0';
const PLIST_MODE = 0o600;

export interface LaunchdJobMove {
  /** The labels now started through the launcher where it stands. */
  moved: string[];
  /** The labels left as they were, each with what has to happen first. */
  kept: { label: string; reason: string }[];
}

interface PlannedMove {
  label: string;
  plistPath: string;
  before: string;
  after: string;
  loaded: LaunchdAgentInspection;
  disabled: boolean;
}

/** A job could not be moved, and every job this call had moved is back as it was, or is named. */
class LaunchdJobMoveError extends Error {
  constructor(
    readonly label: string,
    /** The labels that could not be put back, with the reason; empty when all of them were. */
    readonly notRestored: readonly { label: string; reason: string }[],
    options: { cause: unknown },
  ) {
    const why =
      options.cause instanceof Error ? options.cause.message : String(options.cause);
    super(
      `launchd-job-move-failed: ${label} did not start through the launcher at its new place (${why}); ${
        notRestored.length === 0
          ? 'every job runs as it did before'
          : `not put back: ${notRestored.map((one) => `${one.label} (${one.reason})`).join('; ')}`
      }`,
      options,
    );
    this.name = 'LaunchdJobMoveError';
  }
}

/** How long a moved job may take to run: launchd is slow to start a program on a loaded Mac. */
const START_TIMEOUT_MS = 20_000;
/** A program that ends at once is started over and over, and is caught running in between. */
const STABLE_MS = 1000;

const running = (job: LaunchdAgentInspection) =>
  job.state === 'running' && job.pid !== null;
const started = (job: LaunchdAgentInspection) =>
  running(job) || isLaunchdStartingState(job.state);

/** The DevKit a directory runs with its own `node_modules`, or `null` when it has none. */
async function projectDevkitVersion(directory: string): Promise<string | null> {
  for (let current = directory; ; current = path.dirname(current)) {
    const manifest = await readTextOrNull(
      path.join(current, 'node_modules/stitchdevkit/package.json'),
    );
    if (manifest !== null)
      return z.object({ version: z.string() }).parse(JSON.parse(manifest)).version;
    if (path.dirname(current) === current) return null;
  }
}

/**
 * Why a job has to stay where it is, or `null`. A project's own older DevKit refuses a job started
 * from a place it does not know, so the job waits for that project's update; a one-shot job that is
 * running, or whose result launchd holds, would run a second time.
 */
async function reasonToKeep(
  owner: { root: string; kind: 'service' | 'job' | 'scheduled' },
  loaded: LaunchdAgentInspection,
): Promise<string | null> {
  const version = await projectDevkitVersion(owner.root);
  if (version !== null && Bun.semver.order(version, FIRST_VERSION_AT_THIS_PLACE) < 0)
    return `${owner.root} uses stitchdevkit ${version}, which knows only the previous place; update it there and start the job again`;
  if (owner.kind === 'job' && loaded.loaded)
    return 'a one-shot job would run again; start its stand again to move it';
  if (owner.kind === 'scheduled' && started(loaded))
    return 'its scheduled run is under way; run the installation again when it has ended';
  return null;
}

async function loadAsBefore(
  job: PlannedMove,
  context: { domain: string; runLaunchctl: LaunchctlRunner; sleep?: Sleep },
): Promise<void> {
  if (!job.loaded.loaded) return;
  await loadAndStartLaunchdAgent({
    ...context,
    label: job.label,
    plistPath: job.plistPath,
    startNow: started(job.loaded),
    disableAtBoot: job.disabled,
  });
  /* One that launchd was already failing to start proves nothing about the new place. */
  if (!running(job.loaded)) return;
  const settled = await waitForLaunchdStartSettlement({
    ...context,
    label: job.label,
    mode: 'bootstrap',
    timeoutMs: START_TIMEOUT_MS,
  });
  /* `spawn scheduled` is launchd still trying: a program it cannot execute stays there for ever. */
  if (running(settled)) {
    await (context.sleep ?? Bun.sleep)(STABLE_MS);
    const later = await inspectLaunchdAgent({ ...context, label: job.label });
    if (running(later) && later.pid === settled.pid) return;
    throw new Error(
      `it started and ended again, last exit code ${later.lastExitCodeRaw ?? 'unknown'}`,
    );
  }
  throw new Error(
    `it is ${settled.state ?? 'not loaded'}, last exit code ${settled.lastExitCodeRaw ?? 'unknown'}`,
  );
}

type Sleep = (milliseconds: number) => Promise<void>;

/**
 * Moves every job of `devkit process` and `devkit dev` that starts through the launcher at its
 * previous place to the launcher where it stands now, as one operation.
 *
 * The plists are all planned before one is written. A running job is loaded again and has to run; a
 * job that was stopped or disabled stays so. When one does not come back, the jobs already moved are
 * put back to their previous plists and `LaunchdJobMoveError` names what happened.
 */
export async function moveLaunchdJobs(input: {
  agentsDir: string;
  domain: string;
  launcher: ManagedLaunchdLauncher & { readonly previousExecutable: string };
  runLaunchctl: LaunchctlRunner;
  sleep?: Sleep;
}): Promise<LaunchdJobMove> {
  const { agentsDir, domain, launcher, runLaunchctl } = input;
  const context = {
    domain,
    runLaunchctl,
    ...(input.sleep ? { sleep: input.sleep } : {}),
  };
  const planned: PlannedMove[] = [];
  const kept: LaunchdJobMove['kept'] = [];
  const disabled = await queryLaunchdDisabledMap({ domain, runLaunchctl });
  for (const { label, kind, plistPath, xml } of await managedPlists(agentsDir)) {
    if (!xml.includes(launcher.previousExecutable)) continue;
    const owner =
      kind === 'quick-run' ? quickRunOwner(xml) : parseLaunchdDevStandOwnership(xml);
    if (owner === null) {
      kept.push({ label, reason: 'the plist was edited by hand; start the job again' });
      continue;
    }
    const loaded = await inspectLaunchdAgent({ domain, label, runLaunchctl });
    const reason = await reasonToKeep(owner, loaded);
    if (reason !== null) {
      kept.push({ label, reason });
      continue;
    }
    const signed = signOwnedLaunchdPlist(xml, kind, launcher);
    if (signed.status === 'signed') continue;
    planned.push({
      label,
      plistPath,
      before: xml,
      after: signed.contents,
      loaded,
      disabled: disabled?.get(label) ?? false,
    });
  }
  const touched: PlannedMove[] = [];
  for (const job of planned) {
    touched.push(job);
    try {
      await writeFileAtomic(job.plistPath, job.after, {
        mode: PLIST_MODE,
        durability: 'directory',
      });
      await loadAsBefore(job, context);
    } catch (cause) {
      const notRestored: { label: string; reason: string }[] = [];
      for (const moved of touched.toReversed())
        try {
          await stopLaunchdAgent({ ...context, label: moved.label });
          await writeFileAtomic(moved.plistPath, moved.before, {
            mode: PLIST_MODE,
            durability: 'directory',
          });
          await loadAsBefore(moved, context);
        } catch (error) {
          notRestored.push({
            label: moved.label,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      throw new LaunchdJobMoveError(job.label, notRestored, { cause });
    }
  }
  return { moved: planned.map((job) => job.label), kept };
}

/**
 * The running development jobs whose launcher was replaced on disk under them
 * (`runsFromReplacedLauncher`). They are named and not restarted: what a job is in the middle of, and
 * how long it takes to come back, is known to its project and not to an installation, which an update
 * may start at any quarter of an hour.
 */
export async function jobsOnReplacedLauncher(input: {
  agentsDir: string;
  domain: string;
  launcher: string;
  runLaunchctl: LaunchctlRunner;
  readProgramFiles?: ReadProgramFiles;
}): Promise<string[]> {
  const { agentsDir, domain, launcher, runLaunchctl } = input;
  const found: string[] = [];
  for (const { label } of await managedPlists(agentsDir)) {
    const loaded = await inspectLaunchdAgent({ domain, label, runLaunchctl });
    if (loaded.program !== launcher || loaded.pid === null) continue;
    if (await runsFromReplacedLauncher(loaded.pid, launcher, input.readProgramFiles))
      found.push(label);
  }
  return found;
}

function quickRunOwner(xml: string) {
  const owner = parseLaunchdQuickRunOwnership(xml);
  return owner === null ? null : { root: owner.cwd, kind: 'service' as const };
}

async function managedPlists(agentsDir: string) {
  const found: {
    label: string;
    kind: 'quick-run' | 'dev-stand';
    plistPath: string;
    xml: string;
  }[] = [];
  for (const name of (await readdir(agentsDir)).sort()) {
    const kind = name.startsWith(QUICK_RUN_LAUNCHD_LABEL_PREFIX)
      ? 'quick-run'
      : name.startsWith(DEV_STAND_LAUNCHD_LABEL_PREFIX)
        ? 'dev-stand'
        : null;
    if (kind === null || !name.endsWith('.plist')) continue;
    const plistPath = path.join(agentsDir, name);
    const read = await readBoundedRegularFileNoFollow(plistPath);
    if (read.status !== 'present') continue;
    found.push({
      label: name.slice(0, -'.plist'.length),
      kind,
      plistPath,
      xml: new TextDecoder().decode(read.bytes),
    });
  }
  return found;
}

/**
 * Who still starts the launcher at `executable`: a plist in `agentsDir` that names it, whoever wrote
 * the plist, and a loaded DevKit job registered with it, whatever its plist says by now.
 */
export async function launchdJobsStarting(input: {
  agentsDir: string;
  domain: string;
  executable: string;
  runLaunchctl: LaunchctlRunner;
}): Promise<string[]> {
  const users = new Set<string>();
  for (const name of await readdir(input.agentsDir)) {
    if (!name.endsWith('.plist')) continue;
    const read = await readBoundedRegularFileNoFollow(path.join(input.agentsDir, name));
    if (
      read.status === 'present' &&
      new TextDecoder().decode(read.bytes).includes(input.executable)
    )
      users.add(name.slice(0, -'.plist'.length));
  }
  const listed = await input.runLaunchctl(['list']);
  requireLaunchctlZero(listed, 'launchctl list');
  const labels = commandText(listed, 'stdout', { trim: false, invalid: 'replace' })
    .split('\n')
    .map((line) => line.split('\t')[2]?.trim() ?? '')
    .filter((label) => label.startsWith('com.stitchdevkit.') && !users.has(label));
  for (const label of labels) {
    const printed = await input.runLaunchctl(['print', `${input.domain}/${label}`]);
    /* A job that ended its registration between the two reads starts nothing. */
    if (printed.exitCode !== 0) continue;
    const job = parseLaunchctlPrint(
      commandText(printed, 'stdout', { trim: false, invalid: 'replace' }),
    );
    if (job.program === input.executable) users.add(label);
  }
  return [...users].sort();
}
