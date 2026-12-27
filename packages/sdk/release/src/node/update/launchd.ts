import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { parseLaunchctlPrint } from 'stitchkit/service-host';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import { runStageCommand } from '../../engine/command.ts';
import type { LaunchdController } from '../../host-apps/launchd.ts';
import {
  isLaunchdBootstrapTransitionRace,
  launchctlCapture,
  launchctlRun,
  waitUntilLaunchdReleased,
} from '../../supervisor/launchctl-stage.ts';
import {
  nodeUpdateLaunchArguments,
  previousNodeUpdateLaunchArguments,
  previousShellNodeUpdateLaunchArguments,
} from './launch-agent.ts';
import { loadAdjustedTimeoutMs } from './load-budget.ts';
import { readDarwinParentPid } from './process-table.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from './scheduler-policy.ts';

const LAUNCHCTL_BASE_TIMEOUT_MS = 5_000;
const LAUNCHCTL_MAX_TIMEOUT_MS = 30_000;
const LAUNCHCTL_MAX_OUTPUT_BYTES = 131_072;
const MAX_ANCESTOR_HOPS = 16;

function launchctlBounds(): { timeoutMs: number; maxOutputBytes: number } {
  return {
    timeoutMs: loadAdjustedTimeoutMs(LAUNCHCTL_BASE_TIMEOUT_MS, {
      maxMs: LAUNCHCTL_MAX_TIMEOUT_MS,
    }),
    maxOutputBytes: LAUNCHCTL_MAX_OUTPUT_BYTES,
  };
}

export async function readNodeUpdateLaunchAgentFile(
  plist: string,
): Promise<string | null> {
  const metadata = await lstatOrNull(plist);
  if (!metadata) return null;
  if (
    !metadata.isFile() ||
    metadata.nlink !== 1 ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o022) !== 0
  )
    throw new NodeUpdateRefusal('scheduler-file-conflict');
  const boundary = await createManagedFileBoundary({
    root: path.dirname(plist),
    maxReadBytes: 131_072,
  });
  const file = await boundary.read(path.basename(plist), {
    rejectSymlinks: true,
    singleLink: true,
    stable: true,
  });
  return new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
}

type NodeUpdateLaunchStatus =
  | 'scheduled'
  | 'inactive'
  | 'conflict'
  | 'unlaunchable'
  /** Loaded with a command an earlier node registered: another binary, or the bundle's previous place. */
  | 'previous';

interface NodeUpdateLaunchObservation {
  status: NodeUpdateLaunchStatus;
  /** The loaded job's active PID when `launchctl print` reports one. */
  pid: number | null;
  /** What `launchctl print` said of the job, for the one who has to act on it. */
  jobState: string | null;
  lastExitCode: string | null;
  /** Whether launchd holds a launch constraint (LWCR) for the job. */
  launchConstraint: boolean;
}

const NOT_LOADED: NodeUpdateLaunchObservation = {
  status: 'inactive',
  pid: null,
  jobState: null,
  lastExitCode: null,
  launchConstraint: false,
};

export async function inspectNodeUpdateLaunchAgent(input: {
  uid: number;
  plist: string;
  binRoot: string;
  /** The launcher the job must run; earlier forms are recognised and reported as `previous`. */
  launcher: string;
  /** Signed macOS bundle launcher wrapping `launcher`, when present. */
  bundleExecutable?: string | null;
  /** Where the bundle launcher stood before it moved; a job loaded from there is `previous`. */
  previousBundleExecutable?: string | null;
  controller?: Pick<LaunchdController, 'capture'>;
}): Promise<NodeUpdateLaunchObservation> {
  const observed = await (input.controller?.capture ?? runStageCommand)(
    launchctlCapture(
      ['print', `gui/${input.uid}/${NODE_UPDATE_LAUNCHD_LABEL}`],
      launchctlBounds(),
    ),
  );
  if (observed.exitCode !== 0) {
    if (
      observed.exitCode === 113 &&
      /could not find service|service not found|not loaded/iu.test(
        `${observed.stderr}\n${observed.stdout}`,
      )
    )
      return NOT_LOADED;
    throw new NodeUpdateRefusal('scheduler-launchd-read-unavailable');
  }
  const job = parseLaunchctlPrint(observed.stdout);
  const facts = {
    pid: job.pid,
    jobState: job.jobState,
    lastExitCode: job.lastExitCodeRaw,
    launchConstraint: /LWCR/u.test(job.properties ?? ''),
  };
  const matches = (expected: string[]) =>
    job.path === input.plist &&
    job.program === expected[0] &&
    job.arguments.length === expected.length &&
    job.arguments.every((value, index) => value === expected[index]);
  const current = nodeUpdateLaunchArguments(input.launcher, input.bundleExecutable);
  const previousForms = [
    previousNodeUpdateLaunchArguments(input.binRoot),
    ...(input.bundleExecutable
      ? [previousShellNodeUpdateLaunchArguments(input.launcher)]
      : []),
    ...(input.previousBundleExecutable
      ? [nodeUpdateLaunchArguments(input.launcher, input.previousBundleExecutable)]
      : []),
  ];
  const known = matches(current)
    ? 'current'
    : previousForms.some(matches)
      ? 'previous'
      : null;
  if (known === null) return { status: 'conflict', ...facts };
  const running = job.pid !== null || job.state === 'running';
  if (
    !running &&
    (job.jobState === 'spawn failed' || /needs LWCR update/u.test(job.properties ?? ''))
  )
    return { status: 'unlaunchable', ...facts };
  return { status: known === 'previous' ? 'previous' : 'scheduled', ...facts };
}

export async function readNodeUpdateLaunchAgent(input: {
  uid: number;
  plist: string;
  binRoot: string;
  launcher: string;
  bundleExecutable?: string | null;
  previousBundleExecutable?: string | null;
  controller?: Pick<LaunchdController, 'capture'>;
}): Promise<NodeUpdateLaunchStatus> {
  return (await inspectNodeUpdateLaunchAgent(input)).status;
}
/** Checks whether `selfPid` equals `ancestorPid` or descends from it within a bounded walk. */
async function isProcessOrAncestor(input: {
  ancestorPid: number;
  selfPid: number;
  readParentPid: (pid: number) => Promise<number | null>;
}): Promise<boolean> {
  if (input.ancestorPid <= 1) return false;
  if (input.selfPid === input.ancestorPid) return true;
  let current = input.selfPid;
  const visited = new Set<number>([current]);
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    const parent = await input.readParentPid(current);
    if (parent === null || parent <= 1) return false;
    if (parent === input.ancestorPid) return true;
    if (visited.has(parent)) return false;
    visited.add(parent);
    current = parent;
  }
  return false;
}

async function bootstrapLaunchAgent(input: {
  controller: LaunchdController;
  uid: number;
  plist: string;
  previousWasLoaded: boolean;
  released: boolean;
}): Promise<void> {
  const domain = `gui/${input.uid}`;
  let result = await input.controller.capture(
    launchctlCapture(['bootstrap', domain, input.plist], launchctlBounds()),
  );
  if (isLaunchdBootstrapTransitionRace(input.previousWasLoaded, input.released, result)) {
    await (input.controller.sleep ?? Bun.sleep)(100);
    result = await input.controller.capture(
      launchctlCapture(['bootstrap', domain, input.plist], launchctlBounds()),
    );
  }
  if (result.exitCode !== 0)
    throw new NodeUpdateRefusal('scheduler-bootstrap-failed', {
      cause: new Error(result.stderr || result.stdout),
    });
}

export async function activateNodeUpdateLaunchAgent(input: {
  uid: number;
  plist: string;
  binRoot: string;
  launcher: string;
  bundleExecutable?: string | null;
  previousBundleExecutable?: string | null;
  controller?: LaunchdController;
  onRollback: (action: () => Promise<void>) => void;
  /** Runs after saved files are restored on disk so a previous plist can be re-bootstrapped cleanly. */
  afterRestore?: (action: () => Promise<void>) => void;
  /** The caller is the scheduled job itself; booting it out would end the process doing the update. */
  runningAsTheJob?: boolean;
  /** Reload an already-loaded job via `bootout + bootstrap` when the plist bytes on disk changed. */
  reloadIfLoaded?: boolean;
  /** Current process PID for ancestor checks (defaults to `process.pid`). */
  selfPid?: number;
  /** Parent PID probe for ancestor checks (defaults to `readDarwinParentPid`). */
  readParentPid?: (pid: number) => Promise<number | null>;
}): Promise<'scheduled' | 'deferred-self-bootout'> {
  const controller = input.controller ?? {
    run: runStageCommand,
    capture: runStageCommand,
  };
  const before = await inspectNodeUpdateLaunchAgent({ ...input, controller });
  const reloadingScheduled =
    before.status === 'scheduled' && input.reloadIfLoaded === true;
  if (before.status === 'scheduled' && !reloadingScheduled) return 'scheduled';
  if (before.status === 'conflict')
    throw new NodeUpdateRefusal('scheduler-loaded-job-conflict');
  /*
   * Nothing runs under an unlaunchable job, so removing it cannot take down its own installer. A job
   * registered for an earlier plist (or an earlier command) still runs, and the process that finds it
   * may be that very job (even when an older updater stripped `XPC_SERVICE_NAME` from child env): it
   * cannot remove itself, so it leaves the registration for the next run from a terminal and the node
   * reports it as stale.
   */
  if (before.status === 'previous' || reloadingScheduled) {
    const runningAsTheJob =
      input.runningAsTheJob === true ||
      (before.pid !== null &&
        (await isProcessOrAncestor({
          ancestorPid: before.pid,
          selfPid: input.selfPid ?? process.pid,
          readParentPid: input.readParentPid ?? readDarwinParentPid,
        })));
    if (runningAsTheJob) return 'deferred-self-bootout';
  }
  const service = `gui/${input.uid}/${NODE_UPDATE_LAUNCHD_LABEL}`;
  const previousWasLoaded =
    before.status === 'unlaunchable' ||
    before.status === 'previous' ||
    reloadingScheduled;
  const restorePreviousOnRollback = before.status === 'previous' || reloadingScheduled;
  const bootoutLoaded = async (): Promise<void> => {
    const current = await readNodeUpdateLaunchAgent({ ...input, controller });
    if (current === 'conflict')
      throw new NodeUpdateRefusal('scheduler-rollback-conflict');
    if (current === 'scheduled' || current === 'previous') {
      await controller.run(launchctlRun(['bootout', service], launchctlBounds()));
      const released = await waitUntilLaunchdReleased(
        controller,
        service,
        launchctlBounds(),
      );
      if (!released)
        throw new NodeUpdateRefusal('scheduler-bootstrap-failed', {
          cause: new Error('launchd label remained loaded after rollback bootout'),
        });
    }
  };
  const rebootstrapRestoredPrevious = async (): Promise<void> => {
    const current = await readNodeUpdateLaunchAgent({ ...input, controller });
    if (current === 'previous') return;
    if (current !== 'inactive')
      throw new NodeUpdateRefusal('scheduler-rollback-conflict');
    if ((await lstatOrNull(input.plist)) === null) return;
    await bootstrapLaunchAgent({
      controller,
      uid: input.uid,
      plist: input.plist,
      previousWasLoaded: true,
      released: true,
    });
    const restored = await readNodeUpdateLaunchAgent({ ...input, controller });
    if (restored !== 'previous' && restored !== 'scheduled')
      throw new NodeUpdateRefusal('scheduler-activation-proof-failed');
  };
  if (restorePreviousOnRollback && input.afterRestore) {
    input.afterRestore(rebootstrapRestoredPrevious);
  }
  let released = !previousWasLoaded;
  if (previousWasLoaded) {
    await controller.run(launchctlRun(['bootout', service], launchctlBounds()));
    released = await waitUntilLaunchdReleased(controller, service, launchctlBounds());
    if (!released)
      throw new NodeUpdateRefusal('scheduler-bootstrap-failed', {
        cause: new Error('launchd label remained loaded after bootout'),
      });
  }
  input.onRollback(async () => {
    await bootoutLoaded();
    if (restorePreviousOnRollback && !input.afterRestore) {
      await rebootstrapRestoredPrevious();
    }
  });
  await bootstrapLaunchAgent({
    controller,
    uid: input.uid,
    plist: input.plist,
    previousWasLoaded,
    released,
  });
  if ((await readNodeUpdateLaunchAgent({ ...input, controller })) !== 'scheduled')
    throw new NodeUpdateRefusal('scheduler-activation-proof-failed');
  return 'scheduled';
}
