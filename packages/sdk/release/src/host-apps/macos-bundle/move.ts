import path from 'node:path';
import {
  MacosAppError,
  type MacosCommandRunner,
  uninstallMacosApp,
} from 'stitchkit/service-host/macos';
import { lstatOrNull } from '../../../../src/index.ts';
import {
  type LaunchdJobMove,
  launchdJobsStarting,
  moveLaunchdJobs,
} from '../../supervisor/launchd-bundle-move.ts';
import {
  type LaunchctlRunner,
  resolveLaunchdUserDomain,
  runLaunchctlCommand,
} from '../../supervisor/launchd-managed-agent.ts';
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

interface MoveInput {
  homeDirectory: string;
  uid: number;
  runLaunchctl?: LaunchctlRunner;
  runner?: MacosCommandRunner;
  sleep?: (milliseconds: number) => Promise<void>;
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
 * bundle from the previous one. The bundle must already stand at the present place.
 */
export async function moveToServiceBundle(
  input: MoveInput,
): Promise<LaunchdJobMove & { previousBundle: PreviousBundle }> {
  const runLaunchctl = input.runLaunchctl ?? runLaunchctlCommand;
  const jobs = await moveLaunchdJobs({
    agentsDir: path.join(input.homeDirectory, 'Library/LaunchAgents'),
    domain: await resolveLaunchdUserDomain(input.uid, runLaunchctl),
    launcher: {
      executable: devkitBundlePaths(input.homeDirectory).executablePath,
      previousExecutable: previousDevkitBundlePaths(input.homeDirectory).executablePath,
      bundleIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
    },
    runLaunchctl,
    ...(input.sleep ? { sleep: input.sleep } : {}),
  });
  return { ...jobs, previousBundle: await retirePreviousBundle(input) };
}

/** What a person reads after an installation that had something to move; empty when it had not. */
export function describeBundleMove(
  move: Awaited<ReturnType<typeof moveToServiceBundle>>,
): string[] {
  const { moved, kept, previousBundle } = move;
  return [
    ...(moved.length > 0
      ? [
          `moved ${moved.length} development job(s) to the service bundle: ${moved.join(', ')}`,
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
