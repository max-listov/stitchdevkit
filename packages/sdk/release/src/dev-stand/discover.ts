import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { devkitVersion } from '../../../src/devkit-version.ts';
import { statOrNull } from '../../../src/fs-presence.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import {
  compareSemanticVersions,
  SemanticVersionSchema,
} from '../../../src/semantic-version.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  type DevStandDeclaration,
  DevStandDeclarationSchema,
  DevStandRunnerRefusal,
  formatDevStandZodIssues,
} from './contract.ts';
import { devStandFromApp, isAppDeclarationCandidate } from './from-app.ts';
import { standNodePlaces } from './node-places.ts';
import type { DevStandPage } from './open-page.ts';
import {
  findInstalledDevkitManifest,
  loadDevStandModuleViaBunSubprocess,
  resolveBunForDeclarationLoader,
} from './subprocess-loader.ts';

const DEV_STAND_CONFIG_CANDIDATES: readonly string[] = [
  'devkit.dev.ts',
  'devkit.config.ts',
  'scripts/dev/stand-config.ts',
  'scripts/dev/dev-stand.ts',
];

const InstalledManifestSchema = z.object({ version: z.string() }).loose();

interface DiscoveredDevStandConfig {
  projectRoot: string;
  configFile: string;
}

interface LoadedDevStandDeclaration extends DiscoveredDevStandConfig {
  declaration: DevStandDeclaration;
  fromApp?: boolean;
  developmentIdentity?: ReleaseObservationIdentity;
  issuedPorts?: Record<string, number>;
  /** The page of an application a person opens; absent when it has none. */
  page?: DevStandPage;
}

async function resolveProjectRootForExplicitConfig(configFile: string): Promise<string> {
  const normalized = configFile.replaceAll('\\', '/');
  for (const suffix of ['scripts/dev/stand-config.ts', 'scripts/dev/dev-stand.ts']) {
    if (normalized.endsWith(`/${suffix}`)) {
      return path.dirname(path.dirname(path.dirname(configFile)));
    }
  }
  if (
    path.basename(configFile) === 'devkit.dev.ts' ||
    path.basename(configFile) === 'devkit.config.ts'
  ) {
    return path.dirname(configFile);
  }
  for (let directory = path.dirname(configFile); ; directory = path.dirname(directory)) {
    const pkgStat = await statOrNull(path.join(directory, 'package.json'));
    const gitStat = await statOrNull(path.join(directory, '.git'));
    if (pkgStat !== null || gitStat !== null) {
      return directory;
    }
    if (path.dirname(directory) === directory) return path.dirname(configFile);
  }
}

/**
 * Find the repository's DEV stand declaration: either at the explicit `--config` path or by
 * walking upward from `cwd` checking `devkit.dev.ts`, `scripts/dev/stand-config.ts`, and
 * `scripts/dev/dev-stand.ts`.
 */
export async function findDevStandConfig(input: {
  cwd: string;
  configPath?: string;
}): Promise<DiscoveredDevStandConfig> {
  if (input.configPath !== undefined) {
    const configFile = path.resolve(input.cwd, input.configPath);
    const configStat = await statOrNull(configFile);
    if (configStat === null || !configStat.isFile()) {
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-missing',
        `DEV stand declaration not found at ${configFile}`,
      );
    }
    const projectRoot = await resolveProjectRootForExplicitConfig(configFile);
    return { projectRoot, configFile };
  }

  for (let directory = path.resolve(input.cwd); ; directory = path.dirname(directory)) {
    for (const candidate of DEV_STAND_CONFIG_CANDIDATES) {
      const configFile = path.join(directory, candidate);
      const candidateStat = await statOrNull(configFile);
      if (candidateStat?.isFile()) {
        return { projectRoot: directory, configFile };
      }
    }
    if (path.dirname(directory) === directory) {
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-missing',
        `no ${DEV_STAND_CONFIG_CANDIDATES.join(', ')} found in ${path.resolve(input.cwd)} or above it`,
      );
    }
  }
}

/**
 * Verify that when `stitchdevkit` is installed in the declaration's `node_modules` ancestry,
 * it points to the exact same physical package installation as the running `devkit dev` CLI.
 */
async function verifyDevStandDevkitMatch(input: {
  configFile: string;
  packageRoot?: string;
  version?: string;
}): Promise<void> {
  const manifest = await findInstalledDevkitManifest(path.dirname(input.configFile));
  if (manifest === null) return;
  const runningRoot = await realpath(input.packageRoot ?? devkitPackageRoot);
  const declaredRoot = await realpath(path.dirname(manifest));
  if (declaredRoot === runningRoot) return;
  const version = input.version ?? devkitVersion();
  const declaredVersion = InstalledManifestSchema.safeParse(
    JSON.parse(await readFile(path.join(declaredRoot, 'package.json'), 'utf8')),
  );
  throw new DevStandRunnerRefusal(
    'dev-stand-devkit-mismatch',
    `declaration imports stitchdevkit ${declaredVersion.success ? declaredVersion.data.version : '(version unreadable)'} from ${declaredRoot}, while devkit dev ${version} runs from ${runningRoot}; run the devkit dev from the same installation`,
  );
}

function isCompiledHostSurface(packageRoot?: string): boolean {
  const root = packageRoot ?? devkitPackageRoot;
  return import.meta.url.includes('$bunfs') || root.includes('$bunfs');
}

async function readInstalledDevkitVersion(configFile: string): Promise<string | null> {
  const manifest = await findInstalledDevkitManifest(path.dirname(configFile));
  if (manifest === null) return null;
  try {
    const parsed = InstalledManifestSchema.safeParse(
      JSON.parse(await readFile(manifest, 'utf8')),
    );
    if (!parsed.success) return null;
    const version = SemanticVersionSchema.safeParse(parsed.data.version);
    return version.success ? version.data : null;
  } catch {
    // tolerates: an unreadable local stitchdevkit manifest only omits the version upgrade hint.
    return null;
  }
}

/**
 * Discover, verify DevKit installation alignment, evaluate and validate `devkit.dev.ts`.
 *
 * The declaration is evaluated in a bounded `bun` subprocess on every surface, the compiled host
 * binary and a project's own `node_modules/.bin/devkit` alike: its imports resolve from the
 * repository's `node_modules`, and whatever it prints while it is evaluated stays out of this
 * process's standard output, which `--json` hands to a machine reader.
 */
export async function loadDevStandDeclaration(input: {
  cwd: string;
  configPath?: string;
  bunPath?: string;
  policyDir?: string;
  stateRoot?: string;
  /** The home of the account a node on macOS belongs to; the one of this process when absent. */
  homeDir?: string;
  persistReservations?: boolean;
  platform?: NodeJS.Platform;
  skipDevkitCheck?: boolean;
  hostSurface?: boolean;
  packageRoot?: string;
  version?: string;
}): Promise<LoadedDevStandDeclaration> {
  const discovered = await findDevStandConfig({
    cwd: input.cwd,
    ...(input.configPath !== undefined ? { configPath: input.configPath } : {}),
  });
  const hostSurface = input.hostSurface ?? isCompiledHostSurface(input.packageRoot);
  if (!input.skipDevkitCheck && !hostSurface) {
    await verifyDevStandDevkitMatch({
      configFile: discovered.configFile,
      ...(input.packageRoot !== undefined ? { packageRoot: input.packageRoot } : {}),
      ...(input.version !== undefined ? { version: input.version } : {}),
    });
  }

  const places = () =>
    standNodePlaces({
      platform: input.platform,
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
    });
  const policyDir = input.policyDir ?? places().policyDir;
  const bunExecutable = await resolveBunForDeclarationLoader({
    ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    policyDir,
  });
  const evaluated = await loadDevStandModuleViaBunSubprocess({
    projectRoot: discovered.projectRoot,
    configFile: discovered.configFile,
    bunExecutable,
  });
  const candidate = evaluated.found ? evaluated.candidate : undefined;
  if (candidate === undefined) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `${discovered.configFile} must export default created with defineApp(...) or defineDevStand(...) (or named devStand)`,
    );
  }
  if (isAppDeclarationCandidate(candidate)) {
    const derived = await devStandFromApp({
      candidate,
      projectRoot: discovered.projectRoot,
      policyDir,
      stateRoot: input.stateRoot ?? places().stateRoot,
      persistReservations: input.persistReservations ?? false,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
    return {
      ...discovered,
      declaration: derived.declaration,
      fromApp: true,
      developmentIdentity: derived.identity,
      issuedPorts: derived.issuedPorts,
      ...(derived.page === null ? {} : { page: derived.page }),
    };
  }
  const parsed = DevStandDeclarationSchema.safeParse(candidate);
  if (!parsed.success) {
    let versionHint = '';
    if (hostSurface) {
      const declaredVersion = await readInstalledDevkitVersion(discovered.configFile);
      const runningVersion = SemanticVersionSchema.safeParse(
        input.version ?? devkitVersion(),
      );
      if (
        declaredVersion !== null &&
        runningVersion.success &&
        compareSemanticVersions(declaredVersion, runningVersion.data) > 0
      ) {
        versionHint = `; repository uses stitchdevkit ${declaredVersion} while global devkit dev is ${runningVersion.data} — update the host surface with \`devkit update\` or run \`bun x devkit dev\``;
      }
    }
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `${discovered.configFile} is not a valid DevStandDeclaration: ${formatDevStandZodIssues(parsed.error)}${versionHint}`,
      { cause: parsed.error },
    );
  }

  return {
    ...discovered,
    declaration: parsed.data,
  };
}
