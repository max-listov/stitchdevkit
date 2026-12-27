import path from 'node:path';
import { accountFolders, machineFolders } from './devkit-folders.ts';
import { loadOnDemand } from './load-on-demand.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
  underNodeRoot,
} from './node-target-root.ts';
import { osAccountOf } from './os-account.ts';
import {
  parseRunProgressEnvironment,
  RUN_PROGRESS_DISABLED,
  RUN_PROGRESS_ENVIRONMENT,
  type RunProgressEnvironment,
} from './run-progress-contract.ts';
import { RunProgressReadError } from './run-progress-files.ts';

/** Resolve the current OS account's real (unrooted) run-progress directory. */
async function realAccountRunProgressRoot(): Promise<string> {
  const uid = process.geteuid?.();
  if (uid === undefined) {
    throw new RunProgressReadError(
      'store-unreadable',
      'cannot resolve OS account without effective UID',
    );
  }
  const { home } = await osAccountOf(uid).catch((cause: unknown) => {
    throw new RunProgressReadError(
      'store-unreadable',
      `cannot resolve account home for uid ${uid}`,
      cause,
    );
  });
  return path.join(accountFolders(home).state, 'run-progress');
}

/** Account-local progress root used on unmanaged hosts beside `named-runs`, rooted under `DEVKIT_NODE_ROOT` when staged. */
export async function accountRunProgressRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<string> {
  const realRoot = await realAccountRunProgressRoot();
  const targetRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined
      ? path.resolve(environment[NODE_ROOT_ENVIRONMENT])
      : '/';
  return underNodeRoot(targetRoot, realRoot);
}

/** The folders of this machine's real node, in which nothing but the node itself keeps runs. */
// program-folder: the programs and the journals of a node on macOS lie there too.
async function hostStateRoots(): Promise<string[]> {
  const uid = process.geteuid?.();
  // tolerates: account lookup may fail in restricted environments; the folders of the machine still apply.
  const account = uid === undefined ? null : await osAccountOf(uid).catch(() => null);
  return [
    ...(process.platform === 'linux' ? [machineFolders().data] : []),
    ...(account === null
      ? []
      : [
          accountFolders(account.home).state,
          ...(process.platform === 'darwin'
            ? [path.join(account.home, 'Library/Application Support/StitchDevKit')]
            : []),
        ]),
  ];
}

/** Where the runs of the node with settings in `directory` lie, or `null` when it sets no budget. */
async function budgetedQueueFolder(directory: string): Promise<string | null> {
  // load-on-demand: only a root that may be the one of this machine asks for its settings.
  const { readNodeSettings } = await loadOnDemand(
    () => import('../release/src/node/settings/node-settings.ts'),
  );
  const queue = readNodeSettings(directory, (settings) =>
    settings.places === undefined || settings['run-budget'] === undefined
      ? null
      : { folder: settings['queue-folder'] },
  );
  if (queue === null) return null;
  if (queue.folder !== undefined) return queue.folder;
  // load-on-demand: only a node whose settings name no folder of the queue asks for its profile.
  const { readNodeProfileStateRoot } = await loadOnDemand(
    () => import('../release/src/node/profile-state-root.ts'),
  );
  return readNodeProfileStateRoot(path.join(directory, 'profile.json'));
}

/** Whether `candidateRoot` points at the host's real run-progress directory rather than an isolated fixture root. */
export async function isHostRunProgressRoot(candidateRoot: string): Promise<boolean> {
  const resolved = path.resolve(candidateRoot);
  const inside = (root: string) => resolved.startsWith(`${root}${path.sep}`);
  if ((await hostStateRoots()).some(inside)) return true;
  if (process.platform !== 'linux') return false;
  // tolerates: settings nobody can read do not say that a folder is the node's own.
  const named = await budgetedQueueFolder(machineFolders().config).catch(() => null);
  return named !== null && inside(path.resolve(named));
}

/**
 * Whether this call or the enclosing test process forbids touching real host node roots.
 * A synthetic `environment: {}` passed inside a test worker never clears the process-level guard.
 */
export function refusesRealNodeRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): boolean {
  return (
    environment[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1' ||
    Bun.env[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1'
  );
}

/**
 * Resolve where a standalone executor writes progress when no parent run handed it a context.
 * Returns `null` when a test run opted out of touching the host's real node state (`off` or
 * `DEVKIT_REFUSE_REAL_NODE_ROOT=1` pointing at host state).
 */
export async function resolveStandaloneProgressContext(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<RunProgressEnvironment | null> {
  if (environment[RUN_PROGRESS_ENVIRONMENT] === RUN_PROGRESS_DISABLED) {
    return null;
  }
  const refuseRealHost = refusesRealNodeRoot(environment);
  const inherited = parseRunProgressEnvironment(environment[RUN_PROGRESS_ENVIRONMENT]);
  if (inherited !== null) {
    if (refuseRealHost && (await isHostRunProgressRoot(inherited.root))) {
      return null;
    }
    return inherited;
  }
  const targetRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined
      ? path.resolve(environment[NODE_ROOT_ENVIRONMENT])
      : '/';
  if (refuseRealHost && targetRoot === '/') {
    return null;
  }
  if (process.platform === 'linux') {
    const configDir = path.join(targetRoot, 'etc', 'stitchdevkit');
    const stateRoot = await budgetedQueueFolder(configDir);
    if (stateRoot !== null) {
      const progressRoot = path.join(stateRoot, 'run-progress');
      if (refuseRealHost && (await isHostRunProgressRoot(progressRoot))) return null;
      return {
        root: progressRoot,
        runId: null,
        parentId: null,
        admissionId: null,
        namedRunId: null,
        label: null,
        project: null,
        scope: null,
        visibility: 'group',
      };
    }
  }
  const accountRoot = await accountRunProgressRoot(environment);
  if (refuseRealHost && (await isHostRunProgressRoot(accountRoot))) {
    return null;
  }
  return {
    root: accountRoot,
    runId: null,
    parentId: null,
    admissionId: null,
    namedRunId: null,
    label: null,
    project: null,
    scope: null,
    visibility: 'private',
  };
}
