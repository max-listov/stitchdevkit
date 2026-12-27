import { stat } from 'node:fs/promises';
import { runFiniteCommand } from '../../../../src/command.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { createContainerRuntimeAdapter } from '../driver/container-driver.ts';
import { createDarwinApplicationAdapter } from '../driver/darwin-app.ts';
import type { createRuntimeEffectDriver } from '../driver/drivers.ts';
import { createIosSimulatorAdapter } from '../driver/ios-simulator.ts';
import { createLaunchdRuntimeAdapter } from '../driver/launchd-driver.ts';
import { createLinuxRuntimeProcessAdapter } from '../driver/linux-process.ts';
import { createMacosThirdParty } from '../driver/macos-third-party.ts';
import { createOpenTargetAdapter } from '../driver/open-adapter.ts';
import {
  createDpkgPackageOwner,
  createMacosSystemJob,
} from '../driver/platform-ownership.ts';
import { createSystemdRuntimeAdapter } from '../driver/systemd-driver.ts';
import type { RuntimeCapability } from '../target/plan.ts';

function capability(
  target: RuntimeCapability['target'],
  operations: RuntimeCapability['operations'],
  readiness: RuntimeCapability['readiness'],
  reason: string | null = null,
  variants?: string[],
  streams?: RuntimeCapability['streams'],
  actsAsOsUid?: number,
): RuntimeCapability {
  return {
    target,
    operations,
    readiness,
    reason,
    ...(variants ? { variants } : {}),
    ...(streams ? { streams } : {}),
    ...(actsAsOsUid === undefined ? {} : { actsAsOsUid }),
  };
}

/** The adapters this node offers on its platform, and what each of them is able to do. */
export async function installRuntimeAdapters(input: {
  profile: HostAppsProfile;
  platform: NodeJS.Platform;
  currentBoot: () => Promise<string>;
  systemctl?: string;
}) {
  const { platform, currentBoot } = input;
  const targetAdapters: Parameters<typeof createRuntimeEffectDriver>[0] = {};
  const capabilities: RuntimeCapability[] = [];
  const open = createOpenTargetAdapter({
    platform,
    command: runFiniteCommand,
  });
  targetAdapters['url-file'] = open;
  capabilities.push(capability('url-file', ['observe', 'start'], ['none']));

  if (platform === 'linux') {
    const processAdapter = createLinuxRuntimeProcessAdapter({
      nodeId: input.profile.nodeId,
      bootId: currentBoot,
      stateRoot: input.profile.stateRoot,
    });
    targetAdapters.process = processAdapter;
    targetAdapters.shell = processAdapter;
    capabilities.push(
      capability(
        'process',
        ['observe', 'start', 'stop', 'force'],
        ['none', 'tcp', 'http'],
      ),
      capability('shell', ['observe', 'start', 'stop', 'force'], ['none', 'tcp', 'http']),
    );
    if (input.profile.mode === 'systemd') {
      targetAdapters.systemd = createSystemdRuntimeAdapter({
        nodeId: input.profile.nodeId,
        bootId: currentBoot,
        command: runFiniteCommand,
        ...(input.systemctl ? { systemctl: input.systemctl } : {}),
        packageOwner: createDpkgPackageOwner({ command: runFiniteCommand }),
      });
      capabilities.push(
        /*
         * One channel, because journald keeps one: a unit's stdout and stderr arrive
         * interleaved and are distinguished by priority, not by stream. Declaring
         * `out` and `err` here would invent a split systemd does not make.
         */
        capability(
          'systemd',
          ['observe', 'start', 'stop'],
          ['adapter'],
          null,
          undefined,
          ['combined'],
        ),
      );
    }
    const docker = async (): Promise<'docker' | null> => {
      // tolerates: a docker binary that cannot be stat'ed; the engine is simply not offered.
      try {
        await stat('/usr/bin/docker');
        return 'docker';
      } catch {
        return null;
      }
    };
    const podman = async (): Promise<'podman' | null> => {
      // tolerates: a podman binary that cannot be stat'ed; the engine is simply not offered.
      try {
        await stat('/usr/bin/podman');
        return 'podman';
      } catch {
        return null;
      }
    };
    const containerEngines = (await Promise.all([docker(), podman()])).filter(
      (entry): entry is 'docker' | 'podman' => entry !== null,
    );
    if (containerEngines.length > 0) {
      targetAdapters.container = createContainerRuntimeAdapter({
        nodeId: input.profile.nodeId,
        bootId: currentBoot,
        command: runFiniteCommand,
        /* The engines this node actually found, stated once because enumeration
         * has no target to read them from. */
        enumerate: { engines: containerEngines },
      });
      capabilities.push(
        /*
         * Three real channels, because the `json-file` driver keeps both streams
         * in one file under one clock — read directly, its records were unique
         * and strictly increasing across the two streams together. launchd is
         * refused a combined channel when its streams are separate files with no
         * shared clock; the rule is the same and the sources differ.
         */
        capability(
          'container',
          ['observe', 'start', 'stop'],
          ['adapter'],
          null,
          containerEngines,
          ['out', 'err', 'combined'],
        ),
      );
    }
  } else if (platform === 'darwin') {
    targetAdapters['macos-app'] = createDarwinApplicationAdapter({
      nodeId: input.profile.nodeId,
      bootId: currentBoot,
      command: runFiniteCommand,
    });
    targetAdapters.launchd = createLaunchdRuntimeAdapter({
      nodeId: input.profile.nodeId,
      bootId: currentBoot,
      command: runFiniteCommand,
      systemJob: createMacosSystemJob(),
      thirdParty: createMacosThirdParty({ command: runFiniteCommand }),
      ...(input.profile.observedScopes?.launchd
        ? { enumerate: { domains: input.profile.observedScopes.launchd } }
        : {}),
    });
    targetAdapters['ios-expo'] = createIosSimulatorAdapter({
      nodeId: input.profile.nodeId,
      bootId: currentBoot,
      command: runFiniteCommand,
    });
    capabilities.push(
      capability(
        'macos-app',
        ['observe', 'start', 'stop', 'focus'],
        ['none', 'tcp', 'http', 'adapter'],
      ),
      /*
       * launchd names its own output files in the job declaration: separate
       * files expose `out` and `err`, and a job that gives one path to both
       * streams has one combined channel. Which shape a given job has is
       * answered by reading it, not by the kind.
       */
      capability('launchd', ['observe', 'start', 'stop'], ['adapter'], null, undefined, [
        'out',
        'err',
        'combined',
      ]),
      capability('ios-expo', ['observe', 'start', 'stop'], ['none', 'adapter']),
    );
  }
  return { targetAdapters, capabilities };
}
