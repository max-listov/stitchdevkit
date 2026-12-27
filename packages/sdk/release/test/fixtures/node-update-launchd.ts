import { readTextOrNull } from '../../../src/fs-presence.ts';
import type { LaunchdController } from '../../src/host-apps/launchd.ts';
import {
  nodeUpdateLaunchArguments,
  previousNodeUpdateLaunchArguments,
  previousShellNodeUpdateLaunchArguments,
  xml,
} from '../../src/node/update/launch-agent.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from '../../src/node/update/scheduler-policy.ts';

export function createUpdateLaunchd(input: {
  plist: string;
  binRoot: string;
  /** The launcher the job must run; earlier forms are recognised as `previous`. */
  launcher: string;
  /** Signed macOS bundle launcher wrapping `launcher`. */
  bundleExecutable?: string | null;
  loaded?: boolean;
}) {
  const calls: string[][] = [];
  let pendingReleasePolls = 0;
  let remainingTransientBootstraps = 0;
  const state: {
    loaded: boolean;
    running: boolean;
    pid: number | null;
    conflict: boolean;
    /** The loaded job's launch constraint is bound to a replaced binary: launchd cannot spawn it. */
    unlaunchable: boolean;
    /** The loaded job is an earlier form (`true` = 0.226 direct `devkit`, `'shell'` = unwrapped shell launcher). */
    previous: boolean | 'shell';
    bootstrapExit: number;
    bootstrapStderr: string;
    printExit: number;
    /** Number of `print` polls that still observe the job loaded after `bootout` before launchd releases it. */
    releasePollsBeforeGone: number;
    /** Number of `bootstrap` calls that return transient `Bootstrap failed: 5: Input/output error` before succeeding. */
    transientBootstrapFailures: number;
    /** When true, `bootstrap` derives `state.previous` from the actual plist file on disk. */
    readPlistOnBootstrap: boolean;
  } = {
    loaded: input.loaded ?? false,
    running: false,
    pid: null,
    conflict: false,
    unlaunchable: false,
    previous: false,
    bootstrapExit: 0,
    bootstrapStderr: 'bootstrap refused',
    printExit: 113,
    releasePollsBeforeGone: 0,
    transientBootstrapFailures: 0,
    readPlistOnBootstrap: false,
  };
  const controller: LaunchdController = {
    async run(command) {
      calls.push(command.args);
      if (command.args[0] === 'bootout') {
        if (state.releasePollsBeforeGone > 0) {
          pendingReleasePolls = state.releasePollsBeforeGone;
        } else {
          state.loaded = false;
        }
      }
    },
    async capture(command) {
      calls.push(command.args);
      if (command.args[0] === 'bootstrap') {
        if (remainingTransientBootstraps === 0 && state.transientBootstrapFailures > 0) {
          remainingTransientBootstraps = state.transientBootstrapFailures;
          state.transientBootstrapFailures = 0;
        }
        if (remainingTransientBootstraps > 0) {
          remainingTransientBootstraps -= 1;
          return {
            exitCode: 5,
            stdout: '',
            stderr: 'Bootstrap failed: 5: Input/output error',
          };
        }
        if (state.bootstrapExit === 0) {
          state.loaded = true;
          /* Loading the job again records the constraint of the binary that is there now. */
          state.unlaunchable = false;
          if (state.readPlistOnBootstrap) {
            const plistPath = command.args[2];
            const plistText = plistPath ? await readTextOrNull(plistPath) : null;
            if (plistText !== null) {
              const hasBundle =
                Boolean(input.bundleExecutable) &&
                plistText.includes(
                  `<string>${xml(input.bundleExecutable ?? '')}</string>`,
                );
              const hasLauncher = plistText.includes(
                `<string>${xml(input.launcher)}</string>`,
              );
              if (hasBundle && hasLauncher) state.previous = false;
              else if (hasLauncher) state.previous = 'shell';
              else state.previous = true;
            } else {
              state.previous = false;
            }
          } else {
            state.previous = false;
          }
        }
        return {
          exitCode: state.bootstrapExit,
          stdout: '',
          stderr: state.bootstrapExit === 0 ? '' : state.bootstrapStderr,
        };
      }
      if (pendingReleasePolls > 0) {
        pendingReleasePolls -= 1;
        if (pendingReleasePolls === 0) state.loaded = false;
      }
      if (!command.args[1]?.endsWith(NODE_UPDATE_LAUNCHD_LABEL) || !state.loaded)
        return { exitCode: state.printExit, stdout: '', stderr: 'service not found' };
      const args =
        state.previous === 'shell'
          ? previousShellNodeUpdateLaunchArguments(input.launcher)
          : state.previous
            ? previousNodeUpdateLaunchArguments(input.binRoot)
            : nodeUpdateLaunchArguments(input.launcher, input.bundleExecutable);
      return {
        exitCode: 0,
        stdout: [
          `gui/501/${NODE_UPDATE_LAUNCHD_LABEL} = {`,
          `\tpath = ${input.plist}`,
          `\tstate = ${state.running ? 'running' : 'not running'}`,
          ...(state.pid !== null ? [`\tpid = ${state.pid}`] : []),
          ...(state.unlaunchable
            ? [
                '\tjob state = spawn failed',
                '\tlast exit code = 78: EX_CONFIG',
                '\tproperties = needs LWCR update | managed LWCR | has LWCR',
              ]
            : []),
          `\tprogram = ${state.conflict ? '/foreign/command' : args[0]}`,
          '\targuments = {',
          ...args.map((value) => `\t\t${value}`),
          '\t}',
          '\tresource coalition = {',
          '\t\tstate = active',
          '\t\tprogram = /nested/other',
          '\t}',
          '}',
        ].join('\n'),
        stderr: '',
      };
    },
    sleep: async () => {},
  };
  return { controller, calls, state };
}
