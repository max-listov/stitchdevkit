import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../../src/index.ts';
import type { LaunchdController } from '../../host-apps/launchd.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { renderNodeUpdateLaunchAgent, renderNodeUpdateLauncher } from './launch-agent.ts';
import {
  activateNodeUpdateLaunchAgent,
  readNodeUpdateLaunchAgent,
  readNodeUpdateLaunchAgentFile,
} from './launchd.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import type { NodeUpdateScheduler } from './scheduler-contract.ts';
import {
  NODE_UPDATE_INTERVAL_SECONDS,
  NODE_UPDATE_LAUNCHD_LABEL,
} from './scheduler-policy.ts';

type SchedulerInstallInput = {
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  uid: number;
  activate: boolean;
  controller?: LaunchdController;
  onRollback: (action: () => Promise<void>) => void;
  afterRestore?: (action: () => Promise<void>) => void;
  runningAsTheJob?: boolean;
};

/** Validate original job ownership before writing; start it only after node publication. */
export async function prepareNodeUpdateLaunchAgent(input: SchedulerInstallInput) {
  const plist = input.paths.updateUnit;
  const launcher = input.paths.updateLauncher;
  const log = input.paths.updateLog;
  const bundleExecutable = input.paths.bundleExecutable;
  if (!plist || !launcher || !log)
    throw new NodeUpdateRefusal('scheduler-path-unavailable');
  // The bin root is rooted for projected installations too, just like the profile.
  const homeDirectory = path.resolve(input.paths.binRoot, '../..');
  const expected = renderNodeUpdateLaunchAgent({
    binRoot: input.paths.binRoot,
    homeDirectory,
    launcher: {
      path: launcher,
      log,
      ...(bundleExecutable ? { bundleExecutable } : {}),
    },
  });
  /* Earlier node plists (unattributed bundle, shell-only launcher or direct 0.226 binary) are ours to migrate. */
  const previousBundle = bundleExecutable
    ? renderNodeUpdateLaunchAgent({
        binRoot: input.paths.binRoot,
        homeDirectory,
        launcher: {
          path: launcher,
          log,
          bundleExecutable,
          associatedBundleIdentifiers: null,
        },
      })
    : null;
  const previousShell = renderNodeUpdateLaunchAgent({
    binRoot: input.paths.binRoot,
    homeDirectory,
    launcher: { path: launcher, log },
  });
  const previousDirect = renderNodeUpdateLaunchAgent({
    binRoot: input.paths.binRoot,
    homeDirectory,
  });
  const existing = await readNodeUpdateLaunchAgentFile(plist);
  if (
    existing !== null &&
    existing !== expected &&
    existing !== previousBundle &&
    existing !== previousShell &&
    existing !== previousDirect
  )
    throw new NodeUpdateRefusal('scheduler-file-conflict');
  const plistChanged = existing !== null && existing !== expected;
  const observe = {
    uid: input.uid,
    plist,
    binRoot: input.paths.binRoot,
    launcher,
    ...(bundleExecutable ? { bundleExecutable } : {}),
    ...(input.controller ? { controller: input.controller } : {}),
  };
  const assertLoadedOwner = async () => {
    const loaded = await readNodeUpdateLaunchAgent(observe);
    if (loaded === 'conflict' || (loaded === 'scheduled' && existing === null))
      throw new NodeUpdateRefusal('scheduler-loaded-job-conflict');
  };
  if (input.activate) await assertLoadedOwner();
  if (existing !== expected) {
    await mkdirExactMode(path.dirname(plist), { mode: 0o755, recursive: true });
    await mkdirExactMode(path.dirname(launcher), { mode: 0o755, recursive: true });
    await mkdirExactMode(path.dirname(log), { mode: 0o750, recursive: true });
    /* The launcher first: the plist must never name a file that is not there. */
    await writeFileAtomic(
      launcher,
      renderNodeUpdateLauncher({ binRoot: input.paths.binRoot }),
      {
        mode: 0o755,
      },
    );
    await writeFileAtomic(plist, expected, { mode: 0o644 });
  }
  return {
    async activate(): Promise<NodeUpdateScheduler> {
      if ((await readNodeUpdateLaunchAgentFile(plist)) !== expected)
        throw new NodeUpdateRefusal('scheduler-file-conflict');
      let outcome: 'scheduled' | 'deferred-self-bootout' | 'projected' = 'projected';
      if (input.activate) {
        // Use the original file evidence again: preparation cannot confer loaded ownership.
        await assertLoadedOwner();
        outcome = await activateNodeUpdateLaunchAgent({
          uid: input.uid,
          plist,
          binRoot: input.paths.binRoot,
          launcher,
          ...(bundleExecutable ? { bundleExecutable } : {}),
          ...(plistChanged ? { reloadIfLoaded: true } : {}),
          onRollback: input.onRollback,
          ...(input.afterRestore ? { afterRestore: input.afterRestore } : {}),
          runningAsTheJob:
            input.runningAsTheJob ??
            Bun.env.XPC_SERVICE_NAME === NODE_UPDATE_LAUNCHD_LABEL,
          ...(input.controller ? { controller: input.controller } : {}),
        });
      }
      if (outcome === 'deferred-self-bootout') {
        return {
          manager: 'launchd',
          unit: plist,
          status: 'conflict',
          intervalSeconds: NODE_UPDATE_INTERVAL_SECONDS,
          detail:
            'The updated LaunchAgent plist is written, but the running updater job could not boot itself out; run `devkit-apps-install` from a terminal to load the new LaunchAgent.',
        };
      }
      return {
        manager: 'launchd',
        unit: plist,
        status: outcome === 'scheduled' ? 'scheduled' : 'projected',
        intervalSeconds: NODE_UPDATE_INTERVAL_SECONDS,
        detail:
          outcome === 'scheduled'
            ? 'The user LaunchAgent is loaded with the installed updater arguments.'
            : 'The LaunchAgent is written under the projected root; native activation is not proved.',
      };
    },
  };
}
