import path from 'node:path';
import {
  MacosAppError,
  type MacosCommandRunner,
  uninstallMacosApp,
} from 'stitchkit/service-host/macos';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import {
  jobsOnReplacedLauncher,
  type LaunchdJobMove,
  launchdJobsStarting,
  moveLaunchdJobs,
} from '../../supervisor/launchd-bundle-move.ts';
import {
  type LaunchctlRunner,
  resolveLaunchdUserDomain,
  runLaunchctlCommand,
} from '../../supervisor/launchd-managed-agent.ts';
import type { ReadProgramFiles } from '../../supervisor/launchd-replaced-launcher.ts';
import { createBundleMacosRunner } from './bundle.ts';
import {
  DEVKIT_BUNDLE_IDENTIFIER,
  devkitBundlePaths,
  previousDevkitBundlePaths,
} from './paths.ts';

/** What became of the bundle at its previous place. */
export type PreviousBundle =
  | { state: 'absent' | 'removed' }
  /** Jobs still start it there; it goes with the last of them. */
  | { state: 'in-use'; by: string[] };

/** What an installation did with the development jobs once its bundle stood. */
export interface ServiceBundleMove extends LaunchdJobMove {
  previousBundle: PreviousBundle;
  /** Running jobs whose launcher this or an earlier installation replaced; a restart mends each. */
  onReplaced: string[];
}

interface MoveInput {
  homeDirectory: string;
  uid: number;
  runLaunchctl?: LaunchctlRunner;
  runner?: MacosCommandRunner;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Reads a process's program files (`lsof`); a test stands in for it. */
  readProgramFiles?: ReadProgramFiles;
}

/**
 * Removes the bundle from `~/Applications` once no job starts it there, with its Launch Services
 * record. An app of another product at that path is not ours and stays.
 */
export async function retirePreviousBundle(input: MoveInput): Promise<PreviousBundle> {
  const previous = previousDevkitBundlePaths(input.homeDirectory);
  if ((await lstatOrNull(previous.bundlePath)) === null) return { state: 'absent' };
  const runLaunchctl = input.runLaunchctl ?? runLaunchctlCommand;
  const by = await launchdJobsStarting({
    agentsDir: path.join(input.homeDirectory, 'Library/LaunchAgents'),
    domain: await resolveLaunchdUserDomain(input.uid, runLaunchctl),
    executable: previous.executablePath,
    runLaunchctl,
  });
  if (by.length > 0) return { state: 'in-use', by };
  try {
    await uninstallMacosApp({
      bundlePath: previous.bundlePath,
      bundleIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
      runner: input.runner ?? createBundleMacosRunner(),
    });
  } catch (error) {
    if (error instanceof MacosAppError && error.code === 'FOREIGN_OWNER')
      return { state: 'absent' };
    throw error;
  }
  return { state: 'removed' };
}

/**
 * Moves every development job of this account to the bundle at its present place and removes the
 * bundle from the previous one, then names the jobs that still run from the file an installation
 * replaced. The bundle must already stand at the present place.
 */
export async function moveToServiceBundle(input: MoveInput): Promise<ServiceBundleMove> {
  const runLaunchctl = input.runLaunchctl ?? runLaunchctlCommand;
  const context = {
    agentsDir: path.join(input.homeDirectory, 'Library/LaunchAgents'),
    domain: await resolveLaunchdUserDomain(input.uid, runLaunchctl),
    runLaunchctl,
    ...(input.sleep ? { sleep: input.sleep } : {}),
  };
  const { executablePath } = devkitBundlePaths(input.homeDirectory);
  const jobs = await moveLaunchdJobs({
    ...context,
    launcher: {
      executable: executablePath,
      previousExecutable: previousDevkitBundlePaths(input.homeDirectory).executablePath,
      bundleIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
    },
  });
  const previousBundle = await retirePreviousBundle(input);
  const onReplaced = await jobsOnReplacedLauncher({
    ...context,
    launcher: executablePath,
    ...(input.readProgramFiles ? { readProgramFiles: input.readProgramFiles } : {}),
  });
  return { ...jobs, previousBundle, onReplaced };
}

/** What a person reads after an installation that had something to move; empty when it had not. */
export function describeBundleMove(move: ServiceBundleMove): string[] {
  const { moved, kept, previousBundle, onReplaced } = move;
  return [
    ...(moved.length > 0
      ? [
          `moved ${moved.length} development job(s) to the service bundle: ${moved.join(', ')}`,
        ]
      : []),
    ...(onReplaced.length > 0
      ? [
          `${onReplaced.length} running job(s) keep the bundle that was replaced on disk, and macOS finds no responsible program for them; restart each when it suits its project: ${onReplaced.join(', ')}`,
        ]
      : []),
    ...kept.map((job) => `left ${job.label} at the previous place: ${job.reason}`),
    ...(previousBundle.state === 'removed'
      ? ['removed StitchDevKit.app from ~/Applications']
      : []),
    ...(previousBundle.state === 'in-use'
      ? [
          `StitchDevKit.app stays in ~/Applications while these jobs start it: ${previousBundle.by.join(', ')}`,
        ]
      : []),
  ];
}
