import { mkdir, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { accountFolders } from '../../../src/devkit-folders.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  DEPLOYMENT_BINDINGS_DIRECTORY,
  DeploymentBindingSchema,
} from '../node/policy/deployment-binding-contract.ts';

export const APPS_NODE_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const NodeAliasSchema = z.string().regex(APPS_NODE_ALIAS_PATTERN);

const AppsConsoleConfigSchema = z.strictObject({
  schema: z.literal('apps-console-config/v1'),
  defaultMode: z.enum(['local', 'overlay']).default('local'),
  extraNodes: z.array(NodeAliasSchema).max(32).default([]),
  overlayNodes: z.array(NodeAliasSchema).max(64).default([]),
});

export type AppsConsoleConfig = z.infer<typeof AppsConsoleConfigSchema>;

const DEFAULT_APPS_CONSOLE_CONFIG: AppsConsoleConfig = {
  schema: 'apps-console-config/v1',
  defaultMode: 'local',
  extraNodes: [],
  overlayNodes: [],
};

/** Default per-user console configuration file path. */
function defaultAppsConsoleConfigPath(homeDirectory = os.homedir()): string {
  return path.join(accountFolders(homeDirectory).config, 'apps-console.json');
}

/** Read persisted console preferences; returns defaults fail-closed on missing or invalid JSON. */
export async function readAppsConsoleConfig(
  filePath = defaultAppsConsoleConfigPath(),
): Promise<AppsConsoleConfig> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = AppsConsoleConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { ...DEFAULT_APPS_CONSOLE_CONFIG };
    return {
      schema: 'apps-console-config/v1',
      defaultMode: parsed.data.defaultMode,
      extraNodes: [...new Set(parsed.data.extraNodes)],
      overlayNodes: [...new Set(parsed.data.overlayNodes)],
    };
  } catch {
    // tolerates: absent or corrupt user console config falls back cleanly to local defaults.
    return { ...DEFAULT_APPS_CONSOLE_CONFIG };
  }
}

/** Atomically persist console preferences to the user configuration file. */
export async function writeAppsConsoleConfig(
  config: AppsConsoleConfig,
  filePath = defaultAppsConsoleConfigPath(),
): Promise<void> {
  const validated = AppsConsoleConfigSchema.parse({
    schema: 'apps-console-config/v1',
    defaultMode: config.defaultMode,
    extraNodes: [...new Set(config.extraNodes)],
    overlayNodes: [...new Set(config.overlayNodes)],
  });
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o600,
  });
}

/** Default policy directory holding `deployments/<project>/<env>.json` bindings. */
function defaultAppsPolicyDirectory(): string {
  return path.dirname(hostAppsPlatformPaths({}).profileFile);
}

/**
 * Auto-discover remote peer node aliases from `<policyDir>/deployments/<project>/<env>.json`.
 * Never throws when the directory is absent or contains invalid entries.
 */
export async function discoverPeerNodes(
  policyDirectory = defaultAppsPolicyDirectory(),
): Promise<{
  readonly nodes: readonly string[];
  readonly projectNodes: ReadonlyMap<string, readonly string[]>;
}> {
  const bindingsRoot = path.join(policyDirectory, DEPLOYMENT_BINDINGS_DIRECTORY);
  const discoveredNodes = new Set<string>();
  const projectMap = new Map<string, Set<string>>();

  let projectDirs: string[];
  try {
    const entries = await readdir(bindingsRoot, { withFileTypes: true });
    projectDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    // tolerates: host without a deployments binding directory simply has no discovered peers.
    return { nodes: [], projectNodes: new Map() };
  }

  for (const projectDir of projectDirs) {
    const fullProjectDir = path.join(bindingsRoot, projectDir);
    let files: string[];
    try {
      const entries = await readdir(fullProjectDir, { withFileTypes: true });
      files = entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => entry.name);
    } catch {
      // tolerates: unreadable project binding subdirectory is skipped without blocking other peers.
      continue;
    }
    for (const file of files) {
      try {
        const raw = await readFile(path.join(fullProjectDir, file), 'utf8');
        const parsed = DeploymentBindingSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) continue;
        const { project, node } = parsed.data;
        if (!APPS_NODE_ALIAS_PATTERN.test(node)) continue;
        discoveredNodes.add(node);
        let nodesForProject = projectMap.get(project);
        if (!nodesForProject) {
          nodesForProject = new Set<string>();
          projectMap.set(project, nodesForProject);
        }
        nodesForProject.add(node);
      } catch {
        // tolerates: malformed binding file is ignored so valid peer bindings remain usable.
      }
    }
  }

  const projectNodes = new Map<string, readonly string[]>();
  for (const [project, set] of projectMap) {
    projectNodes.set(project, [...set].sort());
  }
  return {
    nodes: [...discoveredNodes].sort(),
    projectNodes,
  };
}
