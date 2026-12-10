import path from 'node:path';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import type { DoctorCheck } from './doctor-schema.ts';
import { statOrNull } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';
import { APP_DECLARATION_MODULE } from './release-project-modules.ts';

const LEGACY_DECLARATION_FILES: readonly string[] = [
  'scripts/release/project-config.ts',
  'scripts/release/declaration.ts',
  'scripts/releases/project-config.ts',
  'scripts/releases/declaration.ts',
  'scripts/releases/prepare-config.ts',
  'scripts/release/runner.ts',
  'scripts/releases/runner.ts',
  'scripts/release/deploy.ts',
  'scripts/release/bundle.ts',
  'scripts/release/package.json',
  'scripts/releases/package.json',
];

interface PackageManifestSummary {
  readonly name?: string;
  readonly scripts: Record<string, string>;
  readonly dependencies: Record<string, string>;
  readonly workspaces: string[];
}

function parseManifestSummary(raw: string | null): PackageManifestSummary {
  const empty: PackageManifestSummary = { scripts: {}, dependencies: {}, workspaces: [] };
  if (raw === null) return empty;
  const parsed = parseJsonOrNull(raw);
  if (typeof parsed !== 'object' || parsed === null) return empty;
  const rawName = Reflect.get(parsed, 'name');
  const rawScripts = Reflect.get(parsed, 'scripts');
  const rawDeps = Reflect.get(parsed, 'dependencies');
  const rawDevDeps = Reflect.get(parsed, 'devDependencies');
  const rawWorkspaces = Reflect.get(parsed, 'workspaces');

  const scripts: Record<string, string> = {};
  if (typeof rawScripts === 'object' && rawScripts !== null) {
    for (const [k, v] of Object.entries(rawScripts)) {
      if (typeof v === 'string') scripts[k] = v;
    }
  }
  const dependencies: Record<string, string> = {};
  for (const bag of [rawDeps, rawDevDeps]) {
    if (typeof bag === 'object' && bag !== null) {
      for (const [k, v] of Object.entries(bag)) {
        if (typeof v === 'string') dependencies[k] = v;
      }
    }
  }
  let workspaces: string[] = [];
  if (Array.isArray(rawWorkspaces)) {
    workspaces = rawWorkspaces.filter(
      (entry): entry is string => typeof entry === 'string',
    );
  } else if (typeof rawWorkspaces === 'object' && rawWorkspaces !== null) {
    const pkgs = Reflect.get(rawWorkspaces, 'packages');
    if (Array.isArray(pkgs)) {
      workspaces = pkgs.filter((entry): entry is string => typeof entry === 'string');
    }
  }
  return {
    ...(typeof rawName === 'string' && rawName.length > 0 ? { name: rawName } : {}),
    scripts,
    dependencies,
    workspaces,
  };
}

function sanitizeId(raw: string | undefined, fallbackDirName: string): string {
  const base = (raw ?? fallbackDirName).replace(/^@[^/]+\//, '');
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return slug.length > 0 ? slug : 'app';
}

interface SuggestedRole {
  readonly id: string;
  readonly preset: 'bunApi' | 'nextApp' | 'bunWorker';
  readonly dir: string;
}

async function detectSuggestedRoles(
  root: string,
  manifest: PackageManifestSummary,
): Promise<SuggestedRole[]> {
  const roles: SuggestedRole[] = [];
  for (const glob of manifest.workspaces) {
    if (!glob.startsWith('apps/')) continue;
    for await (const relative of new Bun.Glob(`${glob}/package.json`).scan({
      cwd: root,
    })) {
      const dir = path.posix.dirname(relative);
      const pkg = parseManifestSummary(
        await readBoundedRegularFileOrNull(path.join(root, relative)),
      );
      const id = sanitizeId(path.posix.basename(dir), 'app');
      const hasNext = 'next' in pkg.dependencies;
      const preset: SuggestedRole['preset'] = hasNext
        ? 'nextApp'
        : id.includes('worker') || id.includes('job')
          ? 'bunWorker'
          : 'bunApi';
      roles.push({ id, preset, dir });
    }
  }
  roles.sort((left, right) => left.id.localeCompare(right.id));
  if (roles.length > 0) return roles;
  const preset: SuggestedRole['preset'] =
    'next' in manifest.dependencies ? 'nextApp' : 'bunApi';
  return [{ id: 'app', preset, dir: '.' }];
}

async function detectPrismaDir(
  root: string,
  manifest: PackageManifestSummary,
): Promise<string | null> {
  if ((await statOrNull(path.join(root, 'prisma/schema.prisma')))?.isFile()) return '.';
  for (const glob of manifest.workspaces) {
    for await (const relative of new Bun.Glob(`${glob}/prisma/schema.prisma`).scan({
      cwd: root,
    })) {
      return path.posix.dirname(path.posix.dirname(relative));
    }
  }
  return null;
}

function renderStarterConfig(input: {
  id: string;
  roles: readonly SuggestedRole[];
  prismaDir: string | null;
  lifecycleScript: string | null;
}): string {
  const imports = new Set<string>(['defineApp']);
  for (const role of input.roles) imports.add(role.preset);
  if (input.prismaDir !== null) imports.add('prisma');
  const importList = [...imports].sort().join(', ');
  const roleLines = input.roles.map((role) => {
    const args = role.dir === '.' ? '' : `{ dir: '${role.dir}' }`;
    return `    ${role.id}: ${role.preset}(${args}),`;
  });
  const lines = [
    `import { ${importList} } from 'stitchdevkit/app';`,
    'export default defineApp({',
    `  id: '${input.id}',`,
    '  roles: {',
    ...roleLines,
    '  },',
    ...(input.prismaDir !== null
      ? [
          input.prismaDir === '.'
            ? '  migrate: prisma(),'
            : `  migrate: prisma({ dir: '${input.prismaDir}' }),`,
        ]
      : []),
    ...(input.lifecycleScript !== null
      ? [`  gates: { lifecycle: '${input.lifecycleScript}' },`]
      : []),
    '});',
  ];
  return lines.join('\n');
}

/**
 * Advisory migration helper in `devkit-doctor`: detects legacy release declaration layouts
 * (`scripts/release(s)/project-config.ts`, `declaration.ts`, `prepare-config.ts`, `runner.ts`,
 * `package.json`, `deploy.ts`, `bundle.ts`) and emits a concrete migration patch to the canonical
 * root `devkit.config.ts` (`defineApp` from `stitchdevkit/app`) + `devkit-release`.
 *
 * Returns `null` when no legacy release declaration files exist.
 */
export async function declarationMigrationDoctorCheck(
  root: string,
): Promise<DoctorCheck | null> {
  const foundLegacy: string[] = [];
  for (const relative of LEGACY_DECLARATION_FILES) {
    const info = await statOrNull(path.join(root, relative));
    if (info?.isFile()) foundLegacy.push(relative);
  }
  if (foundLegacy.length === 0) return null;

  const hasCanonicalConfig =
    (await statOrNull(path.join(root, APP_DECLARATION_MODULE)))?.isFile() === true;
  const rootManifest = parseManifestSummary(
    await readBoundedRegularFileOrNull(path.join(root, 'package.json')),
  );
  const appId = sanitizeId(rootManifest.name, path.basename(root));
  const roles = await detectSuggestedRoles(root, rootManifest);
  const prismaDir = await detectPrismaDir(root, rootManifest);
  const lifecycleScript =
    rootManifest.scripts.lint !== undefined
      ? 'lint'
      : rootManifest.scripts.lifecycle !== undefined
        ? 'lifecycle'
        : null;
  const starterConfig = renderStarterConfig({
    id: appId,
    roles,
    prismaDir,
    lifecycleScript,
  });

  const steps = [
    hasCanonicalConfig
      ? `1. Remove legacy files superseded by ${APP_DECLARATION_MODULE}: git rm ${foundLegacy.join(' ')}`
      : `1. Create ${APP_DECLARATION_MODULE}:\n${starterConfig}\n2. Remove legacy files: git rm ${foundLegacy.join(' ')}`,
    `${hasCanonicalConfig ? '2' : '3'}. Update root package.json scripts: "release:check": "devkit check", "deploy": "devkit deploy" (and remove "release:prepare")`,
    `${hasCanonicalConfig ? '3' : '4'}. Bind your target node once and verify: devkit bind production --node <ssh-alias> && devkit explain && devkit check`,
  ];

  return {
    id: 'declaration-layout-migration',
    status: 'warning',
    blocking: false,
    detail: `legacy release declaration layout detected (${foundLegacy.join(', ')}); migrate to canonical ${APP_DECLARATION_MODULE} (defineApp):\n${steps.join('\n')}`,
  };
}
