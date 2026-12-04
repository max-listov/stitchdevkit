import path from 'node:path';
import { lstatOrNull } from '../../../../src/index.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { runStageCommand, type StageCapture } from '../../engine/command.ts';
import type { LaunchdController } from '../../host-apps/launchd.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { renderNodeUpdateLaunchAgent } from './launch-agent.ts';
import {
  inspectNodeUpdateLaunchAgent,
  readNodeUpdateLaunchAgentFile,
} from './launchd.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import {
  type NodeUpdateScheduler,
  NodeUpdateSchedulerSchema,
} from './scheduler-contract.ts';
import { NODE_UPDATE_INTERVAL_SECONDS } from './scheduler-policy.ts';
import {
  nextCalendarUpdateAt,
  parseSystemdListTimersNext,
  parseSystemdNextElapse,
} from './scheduler-schedule.ts';

/** A projected plist is a declaration, not proof that this machine runs it. */
export async function readNodeUpdateScheduler(
  input: {
    platform?: NodeJS.Platform;
    targetRoot?: string;
    homeDirectory?: string;
    capture?: StageCapture;
    now?: Date;
  } = {},
): Promise<NodeUpdateScheduler> {
  const paths = hostAppsPlatformPaths(input);
  const now = input.now ?? new Date();
  const unit = paths.platform === 'darwin' ? paths.updateUnit : paths.updateTimer;
  if (!unit) throw new NodeUpdateRefusal('scheduler-path-unavailable');
  const result = (
    status: NodeUpdateScheduler['status'],
    detail: string,
    nextRunAt: string | null = null,
  ) =>
    NodeUpdateSchedulerSchema.parse({
      manager: paths.platform === 'darwin' ? 'launchd' : 'systemd',
      unit,
      status,
      intervalSeconds: NODE_UPDATE_INTERVAL_SECONDS,
      nextRunAt,
      detail,
    });
  try {
    const file = await lstatOrNull(unit);
    if (!file) return result('missing', 'No installed update scheduler file.');
    if (!file.isFile())
      return result('conflict', 'The scheduler path is not a regular file.');
    if (paths.platform === 'darwin') {
      const installed = await readNodeUpdateLaunchAgentFile(unit);
      const launcher = paths.updateLauncher;
      const log = paths.updateLog;
      const bundleExecutable = paths.bundleExecutable;
      if (!launcher || !log) throw new NodeUpdateRefusal('scheduler-path-unavailable');
      const homeDirectory = path.resolve(paths.binRoot, '../..');
      const expected = renderNodeUpdateLaunchAgent({
        binRoot: paths.binRoot,
        homeDirectory,
        launcher: {
          path: launcher,
          log,
          ...(bundleExecutable ? { bundleExecutable } : {}),
        },
      });
      const previousBundle = bundleExecutable
        ? renderNodeUpdateLaunchAgent({
            binRoot: paths.binRoot,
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
        binRoot: paths.binRoot,
        homeDirectory,
        launcher: { path: launcher, log },
      });
      const previousDirect = renderNodeUpdateLaunchAgent({
        binRoot: paths.binRoot,
        homeDirectory,
      });
      if (installed === previousBundle)
        return result(
          'conflict',
          'The LaunchAgent on disk lacks AssociatedBundleIdentifiers for the signed StitchDevKit bundle. Run `devkit-apps-install` from a terminal to replace it.',
        );
      if (installed === previousDirect || installed === previousShell)
        return result(
          'conflict',
          'The LaunchAgent on disk is the form an earlier node wrote: it is not wrapped by the signed StitchDevKit bundle. Run `devkit-apps-install` from a terminal to replace it.',
        );
      if (installed !== expected)
        return result(
          'conflict',
          'The LaunchAgent does not match the installed updater contract.',
        );
    }
    const projected =
      nodeTargetRoot({ targetRoot: input.targetRoot }) !== '/' ||
      paths.platform !== process.platform;
    if (projected && !input.capture)
      return result(
        'projected',
        'Scheduler files are projected; native activation is not proved.',
      );
    if (paths.platform === 'darwin') {
      const uid = process.getuid?.();
      if (uid === undefined)
        return result('unavailable', 'The user launchd domain is unavailable.');
      const controller: Pick<LaunchdController, 'capture'> = {
        capture: input.capture ?? runStageCommand,
      };
      const observed = await inspectNodeUpdateLaunchAgent({
        uid,
        plist: unit,
        binRoot: paths.binRoot,
        launcher: paths.updateLauncher ?? '',
        ...(paths.bundleExecutable ? { bundleExecutable: paths.bundleExecutable } : {}),
        controller,
      });
      /* What launchd itself says, so the person acting on it does not have to run `launchctl print`. */
      const said = [
        observed.jobState ? `job state ${observed.jobState}` : null,
        observed.lastExitCode ? `last exit code ${observed.lastExitCode}` : null,
        observed.launchConstraint ? 'launch constraint (LWCR) held' : null,
      ]
        .filter((part) => part !== null)
        .join(', ');
      const where = paths.updateLog ? ` Its output is in ${paths.updateLog}.` : '';
      return result(
        observed.status === 'previous' ? 'conflict' : observed.status,
        observed.status === 'scheduled'
          ? `The user LaunchAgent is loaded with the installed updater launcher.${where}`
          : observed.status === 'inactive'
            ? 'The user LaunchAgent is not loaded.'
            : observed.status === 'unlaunchable'
              ? `launch-agent-not-running: launchd cannot start the user LaunchAgent (${said || 'spawn failed'}), so the scheduled slots do not run. Run \`devkit-apps-install\` to load it again.${where}`
              : observed.status === 'previous'
                ? `The loaded LaunchAgent still names the command of an earlier node (${said || 'loaded'}); it fails after the next update. Run \`devkit-apps-install\` from a terminal to load the launcher.${where}`
                : 'The loaded LaunchAgent belongs to a different command or plist.',
        observed.status === 'scheduled' ? nextCalendarUpdateAt(now) : null,
      );
    }
    const capture = input.capture ?? runStageCommand;
    const timer = path.basename(unit);
    const query = (args: string[]) =>
      capture({
        command: 'systemctl',
        args,
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: 5_000,
        output: { capture: { maxBytes: 16_384 }, exit: 'judge' },
      });
    const [enabled, active] = await Promise.all([
      query(['is-enabled', timer]),
      query(['is-active', timer]),
    ]);
    if (
      enabled.exitCode === 0 &&
      enabled.stdout.trim() === 'enabled' &&
      active.exitCode === 0 &&
      active.stdout.trim() === 'active'
    ) {
      let nextRunAt: string | null = null;
      try {
        const listed = await query(['list-timers', timer, '--output=json']);
        if (listed.exitCode === 0) {
          nextRunAt = parseSystemdListTimersNext(listed.stdout, timer);
        }
      } catch {
        // tolerates: older systemd or mock capture without `list-timers --output=json`; fall back to `show`.
        nextRunAt = null;
      }
      if (nextRunAt === null) {
        try {
          const elapse = await query([
            'show',
            timer,
            '--property=NextElapseUSecRealtime',
            '--value',
            '--timestamp=utc',
          ]);
          if (elapse.exitCode === 0) {
            nextRunAt = parseSystemdNextElapse(elapse.stdout);
          }
        } catch {
          // tolerates: a mock capture or restricted systemd that does not answer `show` still proves the timer is active.
          nextRunAt = null;
        }
      }
      return result('scheduled', 'The systemd timer is enabled and active.', nextRunAt);
    }
    if (
      ['disabled', 'masked'].includes(enabled.stdout.trim()) ||
      ['inactive', 'failed'].includes(active.stdout.trim())
    )
      return result('inactive', 'The systemd timer is not enabled and active.');
    return result('unavailable', 'The systemd timer state could not be confirmed.');
  } catch {
    return result(
      'unavailable',
      'The installed scheduler could not be safely read or queried.',
    );
  }
}
