import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  TRAFFIC_SWITCH_ARCHITECTURES,
  type TrafficSwitchArchitecture,
  trafficSwitchAssetName,
} from '../../packages/sdk/release/src/traffic-switch/node-install.ts';
import { libraryTreeDigests } from '../../packages/sdk/src/package-library-files.ts';
import {
  buildOnceUnderHold,
  publishByRename,
} from '../../packages/sdk/src/process-hold.ts';
import { GO_TOOLCHAIN, goHostPlatform } from '../go-toolchain.ts';
import { isRegularFile } from '../public-npm-package.ts';
import { buildTrafficSwitchBinary, TRAFFIC_SWITCH_SOURCE } from '../traffic-switch.ts';

/** The machine each switch binary runs on, in the words of a release manifest. */
const TRAFFIC_SWITCH_CPU: Record<TrafficSwitchArchitecture, 'x64' | 'arm64'> = {
  amd64: 'x64',
  arm64: 'arm64',
};

/** The node's traffic switch binaries a release of `version` ships, by asset name. */
export function trafficSwitchReleaseArtifacts(version: string): Array<{
  name: string;
  kind: 'node-binary';
  arch: TrafficSwitchArchitecture;
  platform: 'linux';
  cpu: 'x64' | 'arm64';
}> {
  return TRAFFIC_SWITCH_ARCHITECTURES.map((arch) => ({
    name: trafficSwitchAssetName(version, arch),
    kind: 'node-binary',
    arch,
    platform: 'linux',
    cpu: TRAFFIC_SWITCH_CPU[arch],
  }));
}

const TRAFFIC_SWITCH_CACHE_HOLD_LIMIT_MS = 10 * 60_000;

/** Content digest of the Go traffic-switch sources, builder script and pinned toolchains. */
export async function trafficSwitchBuildInputsDigest(): Promise<string> {
  const [digests, builderScript] = await Promise.all([
    libraryTreeDigests(TRAFFIC_SWITCH_SOURCE),
    readFile(path.join(import.meta.dir, '../traffic-switch.ts')),
  ]);
  const platform = goHostPlatform();
  const hash = createHash('sha256');
  const part = (label: string, value: string | Uint8Array) => {
    hash.update(`${label}\0`);
    hash.update(value);
    hash.update('\0');
  };
  part('go-version', GO_TOOLCHAIN.version);
  part('go-archive', GO_TOOLCHAIN.archives[platform]);
  part('go-host', platform);
  part('bun-version', Bun.version);
  part('builder', builderScript);
  for (const [file, digest] of [...digests].sort(([a], [b]) => a.localeCompare(b))) {
    part(`go:${file}`, digest);
  }
  return hash.digest('hex');
}

/** The switch of one release for one machine: a build of the same inputs is taken from the cache, when one is named. */
export async function buildOrReuseTrafficSwitchBinary(input: {
  cacheRoot: string | null;
  inputsDigest: string | null;
  version: string;
  arch: TrafficSwitchArchitecture;
  output: string;
  goWork?: string;
}): Promise<void> {
  if (input.cacheRoot === null || input.inputsDigest === null) {
    await buildTrafficSwitchBinary({
      version: input.version,
      arch: input.arch,
      output: input.output,
      ...(input.goWork === undefined ? {} : { work: input.goWork }),
    });
    await chmod(input.output, 0o755);
    return;
  }
  const key = createHash('sha256')
    .update([input.inputsDigest, input.version, input.arch].join('\0'))
    .digest('hex')
    .slice(0, 24);
  const cacheDir = path.join(input.cacheRoot, 'traffic-switch');
  await mkdir(cacheDir, { recursive: true });
  const cached = path.join(cacheDir, `devkit-switch-${key}`);
  const hold = `${cached}.hold`;
  await buildOnceUnderHold({
    hold,
    reuse: async () => {
      if (!(await isRegularFile(cached))) return false;
      await copyFile(cached, input.output);
      return true;
    },
    build: async () => {
      const staging = `${cached}.preparing-${process.pid}-${randomUUID()}`;
      try {
        await buildTrafficSwitchBinary({
          version: input.version,
          arch: input.arch,
          output: staging,
          ...(input.goWork === undefined ? {} : { work: input.goWork }),
        });
        await chmod(staging, 0o755);
        await publishByRename(staging, cached);
      } catch (error) {
        await rm(staging, { force: true });
        throw error;
      }
      await copyFile(cached, input.output);
    },
    holdLimitMs: TRAFFIC_SWITCH_CACHE_HOLD_LIMIT_MS,
    expired: (holder) =>
      new Error(
        `traffic-switch-cache-hold-expired: ${hold} is held by ${holder ?? 'a process that named no pid'}`,
      ),
  });
  await chmod(input.output, 0o755);
}
