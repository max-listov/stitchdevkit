import { stat } from 'node:fs/promises';
import { runFiniteCommand } from '../../../../src/index.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { hostAppsAdapters } from '../../host-apps/profile.ts';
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
import { createPm2RuntimeAdapter } from '../driver/pm2-driver.ts';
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
}) {
  const { platform, currentBoot } = input;
  const adapters = hostAppsAdapters(input.profile);
  const targetAdapters: Parameters<typeof createRuntimeEffectDriver>[0] = {};
  const capabilities: RuntimeCapability[] = [];
  const open = createOpenTargetAdapter({
    platform,
    command: runFiniteCommand,
  });
  targetAdapters['url-file'] = open;
  capabilities.push(capability('url-file', ['observe', 'start'], ['none']));

  /*
   * PM2 is one primitive on every platform this node runs on.
   *
   * The adapter asks PM2 as a command and reads `pm2 jlist`, so nothing about it
   * is Linux-specific — but it was registered inside the Linux branch, and the
   * macOS branch offered only `macos-app`, `launchd` and `ios-expo`. So the same
   * service under PM2 was a first-class target on one node and unmanageable on
   * another, and a consumer reading the catalog had to learn which platform it
   * was talking to in order to draw a button. That is the second story this
   * project exists to refuse: the node describes the primitive, the consumer
   * asks. The condition is unchanged — a declared transitional profile and a
   * known PM2 command — and it is now asked once.
   */
  if (adapters.includes('pm2') && input.profile.pm2Command) {
    targetAdapters.pm2 = createPm2RuntimeAdapter({
      nodeId: input.profile.nodeId,
      bootId: currentBoot,
      command: runFiniteCommand,
      pm2Command: input.profile.pm2Command,
      /* Declared areas or none; a guessed PM2_HOME answers about the wrong world. */
      ...(input.profile.observedScopes?.pm2
        ? { enumerate: { scopes: input.profile.observedScopes.pm2 } }
        : {}),
    });
    capabilities.push(
      /*
       * What the kind can present, not what one target has. PM2 usually writes
       * `out` and `err` as separate files that rotate apart, and merging them by
       * time would need a clock they do not share — so there is no invented
       * combined channel. But PM2 also accepts one path for both streams, and
       * such a target genuinely has a single combined channel. Which of the two
       * shapes a target has is answered by reading it: the refusal names the
       * channels that exist on that target.
       */
      capability(
        'pm2',
        ['observe', 'start', 'stop'],
        ['adapter'],
        null,
        undefined,
        ['out', 'err', 'combined'],
        /*
         * One manager, one command, run as whoever this node runs as — so PM2
         * honours exactly this uid and no other. The declared `osUid` of a pm2
         * target used to reach the identity string and nothing else, which made
         * every value of it a silent yes; naming the one honourable value here is
         * what turns that into a refusal in the preview.
         */
        process.getuid?.() ?? 0,
      ),
    );
  }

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
    if (adapters.includes('systemd')) {
      targetAdapters.systemd = createSystemdRuntimeAdapter({
        nodeId: input.profile.nodeId,
        bootId: currentBoot,
        command: runFiniteCommand,
        packageOwner: createDpkgPackageOwner({ command: runFiniteCommand }),
        ...(input.profile.observedScopes?.pm2
          ? {
              pm2Homes: input.profile.observedScopes.pm2.map(
                (scope) => scope.managerScope,
              ),
            }
          : {}),
      });
      capabilities.push(
        /*
         * One channel, because journald keeps one: a unit's stdout and stderr arrive
         * interleaved and are distinguished by priority, not by stream. Declaring
         * `out` and `err` here would invent a split systemd does not make — the same
         * rule that refused an invented `combined` on pm2, from the other end.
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
         * and strictly increasing across the two streams together. pm2 and
         * launchd are refused a combined channel for the opposite reason, two
         * files with no shared clock; the rule is the same and the sources differ.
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
       * launchd names its own output files in the job declaration, so the channels
       * are the same file-backed pair as pm2's — and, as with pm2, a job that gives
       * one path to both streams has one combined channel. Which shape a given job
       * has is answered by reading it, not by the kind.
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
