import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ambientEnvironmentWithoutInspector } from '../../../src/command.ts';
import { devkitVersion } from '../../../src/devkit-version.ts';
import { signalExitStatus } from '../../../src/index.ts';
import { verifyInstalledRelease } from '../../../src/installed-release.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import {
  runTerminalCommand,
  TerminalCommandSignal,
} from '../../../src/terminal-command.ts';
import { isStrictlyInside } from '../artifact/project-containment.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { getActiveReleaseProfileContext } from './release-profile.ts';

/** Guard preventing unbounded re-exec delegation loops across dual installations. */
export const DEVKIT_RELEASE_DELEGATED_ENVIRONMENT = 'DEVKIT_RELEASE_DELEGATED';

const DelegationPackageManifestSchema = z
  .object({
    name: z.string(),
    version: z.string(),
    bin: z.record(z.string(), z.string()).optional(),
  })
  .loose();

export interface DevkitReleasePinVerification {
  version: string;
  source?: string;
  installedPaths?: readonly string[];
}

/**
 * Synchronous structural check used by `releaseDeployConfigOf` to decide whether an exported
 * `releaseDeployConfig` can accept `devkit-release`'s generated runner beside `declaration`.
 */
export function isCanonicalGeneratedReleaseDeployConfigSync(
  config: unknown,
  declarationPath: string,
  projectRoot: string,
): config is ReleaseDeployConfig {
  if (typeof config !== 'object' || config === null) return false;
  if (
    !('runnerEntrypoint' in config) ||
    typeof config.runnerEntrypoint !== 'string' ||
    !path.isAbsolute(config.runnerEntrypoint) ||
    !('projectRoot' in config) ||
    typeof config.projectRoot !== 'string' ||
    !path.isAbsolute(config.projectRoot) ||
    ('generatedRunner' in config && config.generatedRunner !== undefined)
  ) {
    return false;
  }
  return (
    path.basename(config.runnerEntrypoint) === 'runner.ts' &&
    path.resolve(path.dirname(config.runnerEntrypoint)) ===
      path.resolve(path.dirname(declarationPath)) &&
    path.resolve(config.projectRoot) === path.resolve(projectRoot)
  );
}

/**
 * Realpath-verified check used by `runDevkitRelease` before accepting an exported
 * `releaseDeployConfig` without an on-disk `runner.ts`.
 */
export async function isCanonicalGeneratedReleaseDeployConfig(
  config: unknown,
  declarationPath: string,
  projectRoot: string,
): Promise<boolean> {
  if (
    !isCanonicalGeneratedReleaseDeployConfigSync(config, declarationPath, projectRoot)
  ) {
    return false;
  }
  try {
    const [realRunnerDir, realDeclarationDir, realConfigRoot, realProjectRoot] =
      await Promise.all([
        realpath(path.dirname(config.runnerEntrypoint)),
        realpath(path.dirname(declarationPath)),
        realpath(config.projectRoot),
        realpath(projectRoot),
      ]);
    return realRunnerDir === realDeclarationDir && realConfigRoot === realProjectRoot;
  } catch {
    // tolerates: any unresolvable path fails closed as non-canonical so runDevkitRelease refuses it.
    return false;
  }
}

/**
 * Safely delegate `devkit-release` to the declaration's own verified npm installation when a
 * monorepo installs the exact same pinned `stitchdevkit` version at both the repository root and
 * beside its release declaration (for example `scripts/release/node_modules/stitchdevkit`).
 *
 * Returns `{ delegated: false }` on any mismatch, unverified or orphan `node_modules`, symlink
 * escape, or active `DEVKIT_RELEASE_DELEGATED=1` guard so `assertReleaseRunnerDevkit` fails closed.
 */
export async function tryDelegateDualInstalledDevkitRelease(input: {
  cwd: string;
  projectRoot: string;
  declaration: string;
  args: readonly string[];
  packageRoot?: string;
  version?: string;
  verify?: (root: string) => Promise<DevkitReleasePinVerification>;
  env?: Readonly<Record<string, string | undefined>>;
  execute?: typeof runTerminalCommand;
}): Promise<{ delegated: boolean; exitCode?: number }> {
  const env = input.env ?? Bun.env;
  if (env[DEVKIT_RELEASE_DELEGATED_ENVIRONMENT] === '1') {
    return { delegated: false };
  }
  const version = input.version ?? devkitVersion();
  const packageRoot = await realpath(input.packageRoot ?? devkitPackageRoot);
  let manifest: string;
  try {
    manifest = Bun.resolveSync(
      'stitchdevkit/package.json',
      path.dirname(input.declaration),
    );
  } catch {
    // tolerates: unresolved package is reported by assertReleaseRunnerDevkit with its canonical refusal.
    return { delegated: false };
  }
  const declared = await realpath(path.dirname(manifest));
  if (declared === packageRoot) return { delegated: false };
  const realProjectRoot = await realpath(input.projectRoot);
  if (!isStrictlyInside(realProjectRoot, declared)) return { delegated: false };

  let declaredManifest: z.infer<typeof DelegationPackageManifestSchema>;
  try {
    const parsed = DelegationPackageManifestSchema.safeParse(
      JSON.parse(await readFile(path.join(declared, 'package.json'), 'utf8')),
    );
    if (!parsed.success) return { delegated: false };
    declaredManifest = parsed.data;
  } catch {
    // tolerates: unreadable manifest falls through to assertReleaseRunnerDevkit refusal.
    return { delegated: false };
  }
  if (declaredManifest.name !== 'stitchdevkit' || declaredManifest.version !== version) {
    return { delegated: false };
  }
  const binRelative = declaredManifest.bin?.['devkit-release'];
  if (!binRelative) return { delegated: false };

  let pinned: DevkitReleasePinVerification;
  try {
    pinned = await (input.verify ?? ((root) => verifyInstalledRelease({ root })))(
      input.projectRoot,
    );
  } catch {
    // tolerates: pin verification failures fall through to assertReleaseRunnerDevkit refusal.
    return { delegated: false };
  }
  if (
    pinned.source !== 'npm' ||
    pinned.version !== version ||
    !Array.isArray(pinned.installedPaths) ||
    !pinned.installedPaths.includes(declared)
  ) {
    return { delegated: false };
  }

  let realBin: string;
  try {
    const candidateBin = path.resolve(declared, binRelative);
    await lstat(candidateBin);
    realBin = await realpath(candidateBin);
    const binStat = await stat(realBin);
    if (!binStat.isFile() || !isStrictlyInside(declared, realBin)) {
      return { delegated: false };
    }
  } catch {
    // tolerates: missing or escaping bin falls through to assertReleaseRunnerDevkit refusal.
    return { delegated: false };
  }

  const outer = getActiveReleaseProfileContext();
  const separatorIndex = input.args.indexOf('--');
  const optionArgs =
    separatorIndex === -1 ? input.args : input.args.slice(0, separatorIndex);
  const hasProfileArg = optionArgs.some(
    (token) => token === '--profile' || token.startsWith('--profile='),
  );
  const hasEnvArg = optionArgs.some(
    (token) => token === '--env' || token.startsWith('--env='),
  );
  const delegatedArgs = [
    ...(outer?.profilePath && !hasProfileArg ? ['--profile', outer.profilePath] : []),
    ...(outer?.envName && !hasEnvArg ? ['--env', outer.envName] : []),
    ...input.args,
  ];
  const execute = input.execute ?? runTerminalCommand;
  try {
    const exitCode = await execute({
      argv: [process.execPath, '--no-env-file', realBin, ...delegatedArgs],
      cwd: input.cwd,
      environment: ambientEnvironmentWithoutInspector(
        { [DEVKIT_RELEASE_DELEGATED_ENVIRONMENT]: '1' },
        env,
      ),
    });
    return { delegated: true, exitCode };
  } catch (error) {
    if (error instanceof TerminalCommandSignal) {
      return { delegated: true, exitCode: signalExitStatus(error.signal) };
    }
    throw error;
  }
}
