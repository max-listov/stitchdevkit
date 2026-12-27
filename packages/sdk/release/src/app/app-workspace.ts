import path from 'node:path';
import { z } from 'zod';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import {
  type DeclaredPlacement,
  passportFacts,
  RELEASE_PASSPORT_FILE,
} from '../release/passport-read.ts';
import type { AppTree } from './app-tree.ts';

const PackageManifestSchema = z.looseObject({
  name: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  workspaces: z
    .union([
      z.array(z.string()),
      z.looseObject({ packages: z.array(z.string()).optional() }),
    ])
    .optional(),
});
export type AppPackageManifest = z.infer<typeof PackageManifestSchema>;

/** The `package.json` of a directory, refused by name when it is absent or not a manifest. */
export async function readAppManifest(
  tree: AppTree,
  dir: string,
): Promise<AppPackageManifest> {
  const file = path.posix.join(dir, 'package.json');
  let text: string | null;
  try {
    text = await tree.text(file);
  } catch (cause) {
    if (cause instanceof ReleaseRefusal) throw cause;
    throw new ReleaseRefusal(
      'app-package-missing',
      `${file} is not readable (${cause instanceof Error ? cause.message : String(cause)}): a role's gates and build are its package's scripts`,
    );
  }
  if (text === null)
    throw new ReleaseRefusal(
      'app-package-missing',
      `${file} is not readable (ENOENT: no such file or directory): a role's gates and build are its package's scripts`,
    );
  const parsed = PackageManifestSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    throw new ReleaseRefusal(
      'app-package-unreadable',
      `${file} is not a package manifest: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return parsed.data;
}

export function requireAppScript(
  manifest: AppPackageManifest,
  name: string,
  where: string,
  why: string,
): string {
  if (manifest.scripts?.[name] !== undefined) return name;
  throw new ReleaseRefusal(
    'app-script-missing',
    `${where}/package.json has no "${name}" script, and ${why}. Add it to scripts, or declare the role on the lower level (defineManagedApplicationRelease)`,
  );
}

/** Resolves a script in root `package.json`, falling back to `packageDir/package.json` when `packageDir !== '.'`. */
/** A script, and the package that holds it when that is not the root. */
export interface AppScriptLocation {
  script: string;
  cwd?: string;
}

export async function resolveAppScriptLocation(input: {
  tree: AppTree;
  root: AppPackageManifest;
  packageDir: string;
  script: string;
  why: string;
}): Promise<AppScriptLocation> {
  if (input.root.scripts?.[input.script] !== undefined) {
    return { script: input.script };
  }
  if (input.packageDir !== '.') {
    const pkg = await readAppManifest(input.tree, input.packageDir);
    if (pkg.scripts?.[input.script] !== undefined) {
      return { script: input.script, cwd: input.packageDir };
    }
    throw new ReleaseRefusal(
      'app-script-missing',
      `${input.packageDir}/package.json (and ./package.json) has no "${input.script}" script, and ${input.why}. Add it to scripts, or declare the role on the lower level (defineManagedApplicationRelease)`,
    );
  }
  requireAppScript(input.root, input.script, '.', input.why);
  return { script: input.script };
}

function directWorkspaceDependencyNames(manifest: AppPackageManifest): string[] {
  const names: string[] = [];
  for (const group of [
    manifest.dependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ]) {
    if (!group) continue;
    for (const [name, version] of Object.entries(group)) {
      if (version.startsWith('workspace:')) names.push(name);
    }
  }
  return names;
}

/**
 * Direct and transitive workspace package directories a role's package depends on,
 * each returned as `<dir>/**` for selective release impact inputs.
 */
export async function transitiveWorkspaceInputs(input: {
  tree: AppTree;
  root: AppPackageManifest;
  roleDir: string;
  roleManifest: AppPackageManifest;
}): Promise<string[]> {
  const initial = directWorkspaceDependencyNames(input.roleManifest);
  if (initial.length === 0) return [];
  const globs = Array.isArray(input.root.workspaces)
    ? input.root.workspaces
    : (input.root.workspaces?.packages ?? []);
  if (globs.length === 0) return [];
  const byName = new Map<string, { dir: string; manifest: AppPackageManifest }>();
  for (const glob of globs) {
    for (const manifestPath of await input.tree.glob(`${glob}/package.json`)) {
      const dir = path.posix.dirname(manifestPath);
      const manifest = await readAppManifest(input.tree, dir);
      if (manifest.name) byName.set(manifest.name, { dir, manifest });
    }
  }
  const visited = new Set<string>(
    input.roleManifest.name ? [input.roleManifest.name] : [],
  );
  const queue = [...initial];
  const found: string[] = [];
  while (queue.length > 0) {
    const depName = queue.shift();
    if (depName === undefined || visited.has(depName)) continue;
    visited.add(depName);
    const entry = byName.get(depName);
    if (!entry) continue;
    if (entry.dir !== input.roleDir) found.push(`${entry.dir}/**`);
    for (const nested of directWorkspaceDependencyNames(entry.manifest)) {
      if (!visited.has(nested)) queue.push(nested);
    }
  }
  return [...new Set(found)].sort();
}

interface AppPassportPlacements {
  readonly placements: readonly DeclaredPlacement[];
  readonly routesNotApplicable: string | undefined;
  /** Why the passport gave nothing, when it is there and could not be read. */
  readonly unreadable?: string;
}

/** Reads `.passport.json` placements when the file exists and parses cleanly; returns empty otherwise. */
export async function readOptionalAppPassportPlacements(
  tree: AppTree,
): Promise<AppPassportPlacements> {
  const file = path.join(tree.root, RELEASE_PASSPORT_FILE);
  const text = await tree.text(RELEASE_PASSPORT_FILE);
  if (text === null) return { placements: [], routesNotApplicable: undefined };
  try {
    const facts = passportFacts(JSON.parse(text), file);
    return {
      placements: facts.placements,
      routesNotApplicable: facts.notApplicable.routes,
    };
  } catch (error) {
    // tolerates: malformed or incomplete passport is judged by pre-deploy checks; expansion keeps empty placements.
    return {
      placements: [],
      routesNotApplicable: undefined,
      unreadable: error instanceof Error ? error.message : String(error),
    };
  }
}
