import type { BunPlugin } from 'bun';
import { devSdkBaseVersion } from './consumer-dependency-overrides.ts';
import { installedDependency } from './installed-dependency.ts';
import type { ProgramStitchkit } from './program-stitchkit-resolve.ts';
import {
  programStitchkitBaseDirectory,
  programStitchkitImports,
} from './stitchkit-installations.ts';

/** The part of a bundler's plugin builder this needs: Bun's own and the one StitchKit's packaging plugin is handed. */
interface ResolvingBuild {
  onResolve(
    options: { filter: RegExp },
    callback: (args: { path: string }) => { path: string; external: boolean },
  ): unknown;
}

const BARE_STITCHKIT = /^stitchkit(?:\/|$)/;

/**
 * Resolve every bare StitchKit import of a build from the program's own installation, the
 * imports inside this package included. Explicit paths stay untouched, so StitchKit's native
 * guard still judges a loader that is reached by path.
 */
export function resolveStitchkitFromProgram(
  build: ResolvingBuild,
  provider: ProgramStitchkit,
): void {
  build.onResolve({ filter: BARE_STITCHKIT }, (args) => ({
    path: provider.resolve(args.path),
    external: false,
  }));
}

/**
 * One StitchKit for one program: the plugin a project puts first in the `plugins` of a bundle it
 * builds itself when the bundle imports this package beside its own StitchKit.
 *
 * This package installs the StitchKit its tools were proven on, at an exact version, and an
 * application installs its own; unbundled, the two live side by side. A bundle is another
 * boundary: StitchKit's native loader is one per bundle, and its packaging refuses a bundle whose
 * entry reaches a second installation. So in a bundle the program's installation is the only
 * provider — the package's imports resolve from the entrypoint, and an export the program's
 * version lacks fails the build by name instead of shipping two loaders. A program that resolves
 * no installed StitchKit of its own has nothing to choose and the plugin does nothing.
 */
export function programStitchkitProvider(entrypoint: string): BunPlugin {
  return {
    name: 'stitchdevkit-program-stitchkit',
    setup(build) {
      const provider = programStitchkitImports(entrypoint);
      if (provider) resolveStitchkitFromProgram(build, provider);
    },
  };
}

/** Minimum StitchKit range required by `stitchdevkit/release` (`stitchkit/env/file` `readEnvFile(path, options)` and `parseEnvFileText`, `stitchkit/declaration` version 2 since 0.146.0, `stitchkit/service-host` launchd plist/print/domain primitives since 0.142.2, `stitchkit/service-host/macos` since 0.140.0, `stitchkit/primitives` `ProcessInstanceSchema` since 0.138.1, plus `stitchkit/cli` and `stitchkit/cli/publish`). */
const RELEASE_STITCHKIT_RANGE = '>=0.146.0 <1';

/**
 * Why a bundle of this entrypoint cannot be built on the StitchKit it resolves, or `null` when
 * that StitchKit is one this package supports. Checks both `stitchdevkit/release`'s own surface
 * floor (`>=0.146.0 <1`) and the Wire client's peer range. A build that fails asks
 * this to name both versions; a build that works is never refused by it.
 */
export async function programStitchkitRefusal(
  entrypoint: string,
): Promise<string | null> {
  const client = await installedDependency('@stitchwire/client', import.meta.dir);
  const baseDirectory = programStitchkitBaseDirectory(entrypoint);
  if (baseDirectory === null) return null;
  const entry = await installedDependency('stitchkit', baseDirectory);
  if (entry === undefined) return null;
  const ranges = [
    RELEASE_STITCHKIT_RANGE,
    ...(client?.metadata.peerDependencies.stitchkit
      ? [client.metadata.peerDependencies.stitchkit]
      : []),
  ];
  const effectiveVersion =
    devSdkBaseVersion(entry.metadata.version) ?? entry.metadata.version;
  const missing = ranges.find((range) => !Bun.semver.satisfies(effectiveVersion, range));
  return missing === undefined
    ? null
    : `runtime-program-stitchkit-unsupported: the entry resolves stitchkit ${entry.metadata.version}; stitchdevkit/release needs stitchkit ${missing} where the entry is built`;
}
