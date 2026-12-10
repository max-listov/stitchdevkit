import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import {
  presenceOf,
  readdirOrEmpty,
  readTextOrNull,
  statOrNull,
} from '../../../src/fs-presence.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import {
  type DeclaredPlacement,
  passportFacts,
  RELEASE_PASSPORT_FILE,
} from '../release/passport-read.ts';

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

const NON_SHIPPING_TOP_LEVEL = new Set([
  'docs',
  'node_modules',
  'CHANGELOG.md',
  'README.md',
  'LICENSE',
  'LICENSE.md',
  '.git',
  '.github',
  '.devkit',
  '.release-artifacts',
  '.gitignore',
  '.gitattributes',
  '.DS_Store',
]);

/** The `package.json` of a directory, refused by name when it is absent or not a manifest. */
export async function readAppManifest(
  projectRoot: string,
  dir: string,
): Promise<AppPackageManifest> {
  const file = path.join(projectRoot, dir, 'package.json');
  const read = await presenceOf(() => readFile(file, 'utf8'));
  if (read.status !== 'ok') {
    const reason =
      read.status === 'absent'
        ? 'ENOENT: no such file or directory'
        : read.cause instanceof Error
          ? read.cause.message
          : String(read.cause);
    throw new ReleaseRefusal(
      'app-package-missing',
      `${path.relative(projectRoot, file)} is not readable (${reason}): a role's gates and build are its package's scripts`,
    );
  }
  const parsed = PackageManifestSchema.safeParse(JSON.parse(read.value));
  if (!parsed.success) {
    throw new ReleaseRefusal(
      'app-package-unreadable',
      `${path.relative(projectRoot, file)} is not a package manifest: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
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
export async function resolveAppScriptLocation(input: {
  projectRoot: string;
  root: AppPackageManifest;
  packageDir: string;
  script: string;
  why: string;
}): Promise<{ script: string; cwd?: string }> {
  if (input.root.scripts?.[input.script] !== undefined) {
    return { script: input.script };
  }
  if (input.packageDir !== '.') {
    const pkg = await readAppManifest(input.projectRoot, input.packageDir);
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
  projectRoot: string;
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
    for await (const manifestPath of new Bun.Glob(`${glob}/package.json`).scan({
      cwd: input.projectRoot,
    })) {
      const dir = path.posix.dirname(manifestPath);
      const manifest = await readAppManifest(input.projectRoot, dir);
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

function isShippingTopLevel(entry: string): boolean {
  if (entry === '' || entry === '.' || entry === '..') return false;
  if (NON_SHIPPING_TOP_LEVEL.has(entry)) return false;
  if (entry.startsWith('.') && entry !== RELEASE_PASSPORT_FILE) return false;
  return true;
}

/**
 * Derives default `productRelease.unit.shippingPaths` as tracked top-level paths minus `docs`
 * and non-shipping metadata. Falls back to top-level directory entries outside a Git checkout.
 */
export async function deriveShippingPaths(projectRoot: string): Promise<string[]> {
  const gitEntry = await statOrNull(path.join(projectRoot, '.git'));
  if (gitEntry !== null) {
    let listed = null;
    try {
      listed = await runFiniteCommand({
        argv: ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        cwd: projectRoot,
        environment: 'ambient',
        timeoutMs: 10_000,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 4_194_304 } },
      });
    } catch {
      // tolerates: git may be unavailable or the worktree unreadable; fall back to top-level directory scan.
      listed = null;
    }
    if (listed && listed.exitCode === 0) {
      const deleted = new Set<string>();
      try {
        const deletedResult = await runFiniteCommand({
          argv: ['git', 'ls-files', '--deleted', '-z'],
          cwd: projectRoot,
          environment: 'ambient',
          timeoutMs: 10_000,
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 4_194_304 } },
        });
        if (deletedResult.exitCode === 0) {
          for (const entry of commandText(deletedResult, 'stdout', { trim: false }).split(
            '\0',
          )) {
            if (entry.length > 0) deleted.add(entry);
          }
        }
      } catch {
        // tolerates: git deleted-file listing may fail on partial checkouts; keep tracked list intact.
      }
      const topLevels = [
        ...new Set(
          commandText(listed, 'stdout', { trim: false })
            .split('\0')
            .filter((file) => file.length > 0 && !deleted.has(file))
            .map((file) => file.split('/')[0] ?? '')
            .filter(isShippingTopLevel),
        ),
      ].sort();
      if (topLevels.length > 0) return topLevels;
    }
  }
  const entries = (await readdirOrEmpty(projectRoot)).filter(isShippingTopLevel).sort();
  return entries.length > 0 ? entries : ['package.json'];
}

export interface AppPassportPlacements {
  readonly placements: readonly DeclaredPlacement[];
  readonly routesNotApplicable: string | undefined;
}

/** Reads `.passport.json` placements when the file exists and parses cleanly; returns empty otherwise. */
export async function readOptionalAppPassportPlacements(
  projectRoot: string,
): Promise<AppPassportPlacements> {
  const file = path.join(projectRoot, RELEASE_PASSPORT_FILE);
  const text = await readTextOrNull(file);
  if (text === null) return { placements: [], routesNotApplicable: undefined };
  try {
    const facts = passportFacts(JSON.parse(text), file);
    return {
      placements: facts.placements,
      routesNotApplicable: facts.notApplicable.routes,
    };
  } catch {
    // tolerates: malformed or incomplete passport is judged by pre-deploy checks; expansion keeps empty placements.
    return { placements: [], routesNotApplicable: undefined };
  }
}
