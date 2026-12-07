import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { devkitVersion } from '../../../src/devkit-version.ts';
import { statOrNull } from '../../../src/fs-presence.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import {
  compareSemanticVersions,
  SemanticVersionSchema,
} from '../../../src/semantic-version.ts';
import {
  type DevStandDeclaration,
  DevStandDeclarationSchema,
  type DevStandRefusalCode,
  DevStandRefusalCodeSchema,
  DevStandRunnerRefusal,
  formatDevStandZodIssues,
} from './contract.ts';
import {
  loadDevStandModuleViaBunSubprocess,
  resolveBunForDeclarationLoader,
} from './subprocess-loader.ts';

const DEV_STAND_CONFIG_CANDIDATES: readonly string[] = [
  'devkit.dev.ts',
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
}

async function resolveProjectRootForExplicitConfig(configFile: string): Promise<string> {
  const normalized = configFile.replaceAll('\\', '/');
  for (const suffix of ['scripts/dev/stand-config.ts', 'scripts/dev/dev-stand.ts']) {
    if (normalized.endsWith(`/${suffix}`)) {
      return path.dirname(path.dirname(path.dirname(configFile)));
    }
  }
  if (path.basename(configFile) === 'devkit.dev.ts') {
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
async function findDevStandConfig(input: {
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

async function findInstalledDevkitManifest(startDir: string): Promise<string | null> {
  for (let directory = path.resolve(startDir); ; directory = path.dirname(directory)) {
    const candidate = path.join(
      directory,
      'node_modules',
      'stitchdevkit',
      'package.json',
    );
    const candidateStat = await statOrNull(candidate);
    if (candidateStat?.isFile()) return candidate;
    if (path.dirname(directory) === directory) return null;
  }
}

/**
 * Verify that when `stitchdevkit` is installed in the declaration's `node_modules` ancestry,
 * it points to the exact same physical package installation as the running `devkit-dev` CLI.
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
    `declaration imports stitchdevkit ${declaredVersion.success ? declaredVersion.data.version : '(version unreadable)'} from ${declaredRoot}, while devkit-dev ${version} runs from ${runningRoot}; run the devkit-dev from the same installation`,
  );
}

function extractDeclarationExport(loaded: unknown): unknown {
  if (typeof loaded !== 'object' || loaded === null) return undefined;
  if ('default' in loaded && loaded.default !== undefined) return loaded.default;
  if ('devStand' in loaded && loaded.devStand !== undefined) return loaded.devStand;
  return undefined;
}

function isCompiledHostSurface(packageRoot?: string): boolean {
  const root = packageRoot ?? devkitPackageRoot;
  return import.meta.url.includes('$bunfs') || root.includes('$bunfs');
}

function readForeignDevStandRefusal(
  error: unknown,
): { code: DevStandRefusalCode; error: Error } | null {
  if (!(error instanceof Error) || error.name !== 'DevStandRunnerRefusal') return null;
  if (!('code' in error) || typeof error.code !== 'string') return null;
  const parsed = DevStandRefusalCodeSchema.safeParse(error.code);
  if (!parsed.success) return null;
  return { code: parsed.data, error };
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

/** Discover, verify DevKit installation alignment, dynamically load, and validate `devkit.dev.ts`. */
export async function loadDevStandDeclaration(input: {
  cwd: string;
  configPath?: string;
  bunPath?: string;
  policyDir?: string;
  skipDevkitCheck?: boolean;
  hostSurface?: boolean;
  subprocessLoader?: boolean;
  packageRoot?: string;
  version?: string;
}): Promise<LoadedDevStandDeclaration> {
  const discovered = await findDevStandConfig({
    cwd: input.cwd,
    ...(input.configPath !== undefined ? { configPath: input.configPath } : {}),
  });
  const compiledHost = isCompiledHostSurface(input.packageRoot);
  const hostSurface = input.hostSurface ?? compiledHost;
  if (!input.skipDevkitCheck && !hostSurface) {
    await verifyDevStandDevkitMatch({
      configFile: discovered.configFile,
      ...(input.packageRoot !== undefined ? { packageRoot: input.packageRoot } : {}),
      ...(input.version !== undefined ? { version: input.version } : {}),
    });
  }

  let candidate: unknown;
  if (input.subprocessLoader ?? compiledHost) {
    const bunExecutable = await resolveBunForDeclarationLoader({
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
      ...(input.policyDir !== undefined ? { policyDir: input.policyDir } : {}),
    });
    const evaluated = await loadDevStandModuleViaBunSubprocess({
      projectRoot: discovered.projectRoot,
      configFile: discovered.configFile,
      bunExecutable,
    });
    candidate = evaluated.found ? evaluated.candidate : undefined;
  } else {
    let loaded: unknown;
    try {
      loaded = await loadOnDemand(
        () => import(pathToFileURL(discovered.configFile).href),
      );
    } catch (error) {
      if (error instanceof DevStandRunnerRefusal) throw error;
      const foreign = readForeignDevStandRefusal(error);
      if (foreign !== null) {
        throw new DevStandRunnerRefusal(foreign.code, foreign.error.message, {
          cause: foreign.error,
          preserveMessage: true,
        });
      }
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `failed to load ${discovered.configFile}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    candidate = extractDeclarationExport(loaded);
  }
  if (candidate === undefined) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `${discovered.configFile} must export default (or named devStand) created with defineDevStand(...)`,
    );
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
        versionHint = `; repository uses stitchdevkit ${declaredVersion} while global devkit-dev is ${runningVersion.data} — update the host surface with \`devkit update\` or run \`bun x devkit-dev\``;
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
