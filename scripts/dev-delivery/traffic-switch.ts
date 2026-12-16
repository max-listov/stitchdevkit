import { chmod, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type TrafficSwitchArchitecture,
  type TrafficSwitchAsset,
  trafficSwitchAssetName,
} from '../../packages/sdk/release/src/traffic-switch/node-install.ts';
import { sha256Hex } from '../../packages/sdk/src/canonical-json.ts';
import { buildTrafficSwitchBinary } from '../traffic-switch.ts';

/**
 * Build each requested Linux `devkit-switch` binary from `traffic-switch/` at most once per
 * `dev:deliver` run, reusing the packed build's scratch root so `build.release()` cleans it up.
 */
export function createWorkingTreeTrafficSwitchResolver(input: {
  version: string;
  suiteRoot: string;
}): (arch: TrafficSwitchArchitecture) => Promise<TrafficSwitchAsset> {
  const cache = new Map<TrafficSwitchArchitecture, Promise<TrafficSwitchAsset>>();
  return (arch) => {
    const existing = cache.get(arch);
    if (existing !== undefined) return existing;
    const built = (async (): Promise<TrafficSwitchAsset> => {
      const output = path.join(
        input.suiteRoot,
        trafficSwitchAssetName(input.version, arch),
      );
      await buildTrafficSwitchBinary({
        version: input.version,
        arch,
        output,
      });
      await chmod(output, 0o755);
      const sha256 = sha256Hex(new Uint8Array(await readFile(output)));
      return { path: output, sha256, version: input.version };
    })();
    cache.set(arch, built);
    return built;
  };
}
