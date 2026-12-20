import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CodedError } from '../coded-error.ts';
import {
  lstatOrNull,
  readDirentsOrNull,
  readTextOrNull,
  statOrNull,
} from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { codeWithoutComments } from '../source-comments.ts';

export interface PrismaGeneratorDeclaration {
  readonly name: string;
  readonly provider: string;
  readonly output: string | null;
  readonly schemaFile: string;
}

export interface ResolvedPrismaWorkspace {
  readonly repoRoot: string;
  readonly packageRoot: string;
  /** Schema path relative to `packageRoot` (either a `.prisma` file or a directory of `.prisma` files). */
  readonly schemaRelativePath: string;
  /** Absolute path to the schema file or directory. */
  readonly schemaAbsolutePath: string;
  /** Whether `schemaAbsolutePath` is a multi-file schema directory. */
  readonly schemaIsDirectory: boolean;
  /** Sorted `.prisma` files relative to `packageRoot`. */
  readonly schemaFiles: readonly string[];
  /** Parsed `generator` declarations across all schema files. */
  readonly generators: readonly PrismaGeneratorDeclaration[];
  /** Unique resolved absolute output directories declared by generators. */
  readonly outputDirs: readonly string[];
  /** Relative output directories from `packageRoot` (POSIX). */
  readonly outputRelativeDirs: readonly string[];
}

const PRISMA_CONFIG_CANDIDATES: readonly string[] = [
  'prisma.config.ts',
  'prisma.config.mts',
  'prisma.config.js',
  'prisma.config.mjs',
  'prisma.config.cts',
  'prisma.config.cjs',
  'prisma.schema.config.ts',
  'prisma.schema.config.mts',
  'prisma.schema.config.js',
  'prisma.schema.config.mjs',
  'prisma7.config.ts',
  'prisma7.config.js',
];

const BUILTIN_PRISMA_PROVIDERS: ReadonlySet<string> = new Set([
  'prisma-client',
  'prisma-client-js',
]);

const SKIPPED_SCAN_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  '.next-dev',
  'vendor',
  '.devkit',
  'examples',
  'fixtures',
  'test',
  'tests',
]);

function toPosix(value: string): string {
  return value.replaceAll('\\', '/');
}

function isContainedIn(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Strip Prisma `//` and `/* ... *\/` comments while preserving string literals. */
export function stripPrismaComments(source: string): string {
  let out = '';
  let index = 0;
  let inString = false;

  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];

    if (inString) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        index += 2;
        continue;
      }
      if (ch === '"') inString = false;
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      index += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      index += 2;
      while (
        index < source.length &&
        !(source[index] === '*' && source[index + 1] === '/')
      ) {
        if (source[index] === '\n') out += '\n';
        index += 1;
      }
      index += 2;
      continue;
    }

    out += ch;
    index += 1;
  }

  return out;
}

/** Parse all `generator <name> { ... }` blocks from a Prisma schema file. */
export function parsePrismaGenerators(
  source: string,
  schemaFile: string,
): PrismaGeneratorDeclaration[] {
  const stripped = stripPrismaComments(source);
  const declarations: PrismaGeneratorDeclaration[] = [];
  const blockPattern = /\bgenerator\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}]*)\}/gu;

  for (const match of stripped.matchAll(blockPattern)) {
    const name = match[1];
    const body = match[2];
    if (!name || body === undefined) continue;
    const providerMatch = /\bprovider\s*=\s*"([^"]+)"/u.exec(body);
    const provider = providerMatch?.[1]?.trim();
    if (!provider) continue;
    const outputMatch = /\boutput\s*=\s*"([^"]+)"/u.exec(body);
    const output = outputMatch?.[1]?.trim() ?? null;
    declarations.push({ name, provider, output, schemaFile });
  }

  return declarations;
}

/** Return npm package names whose installed versions affect code generation. */
export function generatorPackageNames(
  generators: readonly PrismaGeneratorDeclaration[],
): string[] {
  const names = new Set<string>(['prisma', '@prisma/client']);
  for (const generator of generators) {
    if (BUILTIN_PRISMA_PROVIDERS.has(generator.provider)) continue;
    if (
      generator.provider.startsWith('.') ||
      generator.provider.startsWith('/') ||
      generator.provider.includes(' ')
    ) {
      continue;
    }
    names.add(generator.provider);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

async function extractSchemaFromConfigText(
  configPath: string,
  visited: Set<string>,
): Promise<string | null> {
  const normalized = path.resolve(configPath);
  if (visited.has(normalized)) return null;
  visited.add(normalized);

  const raw = await readTextOrNull(normalized);
  if (raw === null) return null;
  const code = codeWithoutComments(path.basename(normalized), raw);
  const direct = /\bschema\s*:\s*['"]([^'"]+)['"]/u.exec(code);
  if (direct?.[1]) return direct[1];

  const importPattern =
    /\bimport\s+[^;]*?\bfrom\s+['"](\.[^'"]+)['"]|\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/gu;
  for (const match of code.matchAll(importPattern)) {
    const specifier = match[1] ?? match[2];
    if (!specifier?.includes('schema')) continue;
    const base = path.resolve(path.dirname(normalized), specifier);
    const candidates =
      path.extname(base) !== ''
        ? [base]
        : [`${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`, `${base}.cjs`];
    for (const candidate of candidates) {
      const nested = await extractSchemaFromConfigText(candidate, visited);
      if (nested !== null) return nested;
    }
  }
  return null;
}

async function findPrismaConfigInDir(directory: string): Promise<string | null> {
  for (const candidate of PRISMA_CONFIG_CANDIDATES) {
    const fullPath = path.join(directory, candidate);
    const info = await statOrNull(fullPath);
    if (info?.isFile()) return fullPath;
  }
  return null;
}

async function findGitOrWorkspaceRoot(startDir: string): Promise<string> {
  let current = path.resolve(startDir);
  let fallback = current;
  for (;;) {
    const gitEntry = await lstatOrNull(path.join(current, '.git'));
    if (gitEntry !== null) return current;
    const manifestRaw = await readTextOrNull(path.join(current, 'package.json'));
    if (manifestRaw !== null) {
      const parsed = parseJsonOrNull(manifestRaw);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        Array.isArray(Reflect.get(parsed, 'workspaces'))
      ) {
        return current;
      }
      fallback = current;
    }
    const parent = path.dirname(current);
    if (parent === current) return fallback;
    current = parent;
  }
}

async function readWorkspacePackageDirs(root: string): Promise<string[]> {
  const raw = await readTextOrNull(path.join(root, 'package.json'));
  if (raw === null) return [];
  const parsed = parseJsonOrNull(raw);
  if (typeof parsed !== 'object' || parsed === null) return [];
  const workspaces = Reflect.get(parsed, 'workspaces');
  const rawWorkspaces: unknown = Array.isArray(workspaces)
    ? workspaces
    : typeof workspaces === 'object' && workspaces !== null
      ? Reflect.get(workspaces, 'packages')
      : [];
  const patterns: string[] = Array.isArray(rawWorkspaces)
    ? rawWorkspaces.filter((entry): entry is string => typeof entry === 'string')
    : [];

  const dirs = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) continue;
    const cleaned = pattern.replace(/\/+$/u, '');
    if (cleaned.endsWith('/*')) {
      const parentRel = cleaned.slice(0, -2);
      const entries = await readDirentsOrNull(path.join(root, parentRel));
      for (const entry of entries ?? []) {
        if (!entry.isDirectory() || SKIPPED_SCAN_DIRS.has(entry.name)) continue;
        dirs.add(path.join(root, parentRel, entry.name));
      }
    } else if (!cleaned.includes('*')) {
      const candidate = path.join(root, cleaned);
      if ((await statOrNull(candidate))?.isDirectory()) dirs.add(candidate);
    }
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

async function collectPrismaFilesInTarget(
  packageRoot: string,
  schemaAbsolutePath: string,
): Promise<{ readonly isDirectory: boolean; readonly files: string[] }> {
  const info = await statOrNull(schemaAbsolutePath);
  if (info === null) {
    throw new CodedError(
      'prisma-schema-not-found',
      `Prisma schema path does not exist: ${schemaAbsolutePath}`,
    );
  }
  if (info.isFile()) {
    return {
      isDirectory: false,
      files: [toPosix(path.relative(packageRoot, schemaAbsolutePath))],
    };
  }
  if (!info.isDirectory()) {
    throw new CodedError(
      'prisma-schema-not-found',
      `Prisma schema path is neither a file nor a directory: ${schemaAbsolutePath}`,
    );
  }

  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readDirentsOrNull(dir);
    for (const entry of entries ?? []) {
      if (entry.name === 'migrations' || SKIPPED_SCAN_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.prisma')) {
        found.push(toPosix(path.relative(packageRoot, full)));
      }
    }
  };
  await walk(schemaAbsolutePath);
  found.sort((a, b) => a.localeCompare(b));
  if (found.length === 0) {
    throw new CodedError(
      'prisma-schema-not-found',
      `Prisma schema directory contains no .prisma files: ${schemaAbsolutePath}`,
    );
  }
  return { isDirectory: true, files: found };
}

async function detectSchemaPathInPackage(
  packageRoot: string,
  explicitConfig?: string,
): Promise<string | null> {
  if (explicitConfig !== undefined) {
    const configAbs = path.resolve(packageRoot, explicitConfig);
    if ((await statOrNull(configAbs))?.isFile() !== true) {
      throw new CodedError(
        'prisma-config-not-found',
        `Prisma config file does not exist: ${configAbs}`,
      );
    }
    const configured = await extractSchemaFromConfigText(configAbs, new Set());
    if (configured !== null) return path.resolve(path.dirname(configAbs), configured);
  }

  const discoveredConfig = await findPrismaConfigInDir(packageRoot);
  if (discoveredConfig !== null) {
    const configured = await extractSchemaFromConfigText(discoveredConfig, new Set());
    if (configured !== null) {
      const candidate = path.resolve(path.dirname(discoveredConfig), configured);
      if ((await statOrNull(candidate)) !== null) return candidate;
    }
  }

  const prismaDir = path.join(packageRoot, 'prisma');
  const prismaDirEntries = await readDirentsOrNull(prismaDir);
  if (prismaDirEntries !== null) {
    const prismaFiles = prismaDirEntries.filter(
      (entry) => entry.isFile() && entry.name.endsWith('.prisma'),
    );
    if (prismaFiles.length > 1) return prismaDir;
    const defaultNested = path.join(prismaDir, 'schema.prisma');
    if ((await statOrNull(defaultNested))?.isFile()) return defaultNested;
  }

  const rootSchema = path.join(packageRoot, 'schema.prisma');
  if ((await statOrNull(rootSchema))?.isFile()) return rootSchema;
  return null;
}

async function resolveWorkspaceTarget(input: {
  readonly repoRoot: string;
  readonly packageRoot: string;
  readonly schemaAbsolutePath: string;
}): Promise<ResolvedPrismaWorkspace> {
  const realRepo = await realpath(input.repoRoot);
  const realPackage = await realpath(input.packageRoot);
  const realSchema = await realpath(input.schemaAbsolutePath);
  if (!isContainedIn(realRepo, realSchema)) {
    throw new CodedError(
      'prisma-schema-outside-root',
      `Prisma schema escapes repository root: ${input.schemaAbsolutePath}`,
    );
  }

  const collected = await collectPrismaFilesInTarget(realPackage, realSchema);
  const generators: PrismaGeneratorDeclaration[] = [];
  for (const relativeFile of collected.files) {
    const content = await readFile(path.join(realPackage, relativeFile), 'utf8');
    generators.push(...parsePrismaGenerators(content, relativeFile));
  }

  const outputDirSet = new Set<string>();
  for (const generator of generators) {
    if (generator.output === null) continue;
    const declaringDir = path.dirname(path.join(realPackage, generator.schemaFile));
    const resolvedOutput = path.resolve(declaringDir, generator.output);
    if (!isContainedIn(realRepo, resolvedOutput)) {
      throw new CodedError(
        'prisma-output-outside-root',
        `Generator "${generator.name}" output escapes repository root: ${generator.output}`,
      );
    }
    outputDirSet.add(resolvedOutput);
  }

  if (outputDirSet.size === 0) {
    throw new CodedError(
      'prisma-output-missing',
      `No generator in ${toPosix(path.relative(realRepo, realSchema))} declares an explicit output directory`,
    );
  }

  const outputDirs = [...outputDirSet].sort((a, b) => a.localeCompare(b));
  const outputRelativeDirs = outputDirs.map((dir) =>
    toPosix(path.relative(realPackage, dir)),
  );
  const schemaRelativePath = toPosix(path.relative(realPackage, realSchema));

  return {
    repoRoot: realRepo,
    packageRoot: realPackage,
    schemaRelativePath,
    schemaAbsolutePath: realSchema,
    schemaIsDirectory: collected.isDirectory,
    schemaFiles: collected.files,
    generators,
    outputDirs,
    outputRelativeDirs,
  };
}

/** Resolve the single Prisma workspace targeted by `devkit prisma generate`. */
export async function resolvePrismaWorkspace(input: {
  readonly cwd: string;
  readonly schema?: string;
  readonly config?: string;
}): Promise<ResolvedPrismaWorkspace> {
  const cwd = path.resolve(input.cwd);
  const repoRoot = await findGitOrWorkspaceRoot(cwd);

  if (input.schema !== undefined) {
    const schemaAbs = path.resolve(cwd, input.schema);
    let packageRoot = cwd;
    const schemaDir = (await statOrNull(schemaAbs))?.isDirectory()
      ? schemaAbs
      : path.dirname(schemaAbs);
    let cursor = schemaDir;
    while (isContainedIn(cwd, cursor)) {
      if ((await statOrNull(path.join(cursor, 'package.json')))?.isFile()) {
        packageRoot = cursor;
        break;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return await resolveWorkspaceTarget({
      repoRoot,
      packageRoot,
      schemaAbsolutePath: schemaAbs,
    });
  }

  if (input.config !== undefined) {
    const configAbs = path.resolve(cwd, input.config);
    if ((await statOrNull(configAbs))?.isFile() !== true) {
      throw new CodedError(
        'prisma-config-not-found',
        `Prisma config file does not exist: ${configAbs}`,
      );
    }
    const configured = await extractSchemaFromConfigText(configAbs, new Set());
    if (configured === null) {
      throw new CodedError(
        'prisma-schema-not-found',
        `Could not determine Prisma schema from config ${input.config} in ${cwd}`,
      );
    }
    const configDir = path.dirname(configAbs);
    const schemaAbs = path.resolve(configDir, configured);
    return await resolveWorkspaceTarget({
      repoRoot,
      packageRoot: configDir,
      schemaAbsolutePath: schemaAbs,
    });
  }

  const directSchema = await detectSchemaPathInPackage(cwd);
  if (directSchema !== null) {
    return await resolveWorkspaceTarget({
      repoRoot,
      packageRoot: cwd,
      schemaAbsolutePath: directSchema,
    });
  }

  const workspaceDirs = await readWorkspacePackageDirs(cwd);
  const matched: Array<{ packageRoot: string; schemaAbsolutePath: string }> = [];
  for (const dir of workspaceDirs) {
    const candidate = await detectSchemaPathInPackage(dir);
    if (candidate !== null) {
      matched.push({ packageRoot: dir, schemaAbsolutePath: candidate });
    }
  }

  if (matched.length === 1 && matched[0] !== undefined) {
    return await resolveWorkspaceTarget({
      repoRoot,
      packageRoot: matched[0].packageRoot,
      schemaAbsolutePath: matched[0].schemaAbsolutePath,
    });
  }

  if (matched.length > 1) {
    const list = matched
      .map((entry) => toPosix(path.relative(cwd, entry.packageRoot)))
      .join(', ');
    throw new CodedError(
      'prisma-workspace-ambiguous',
      `Multiple Prisma workspaces found (${list}); pass --cwd <dir> or --schema <path>`,
    );
  }

  throw new CodedError(
    'prisma-schema-not-found',
    `No Prisma schema found in ${cwd} or its workspace packages`,
  );
}

/** Discover all Prisma packages inside a repository for read-only diagnostics (`devkit doctor`). */
export async function discoverRepositoryPrismaPackages(
  repoRoot: string,
): Promise<ResolvedPrismaWorkspace[]> {
  const resolvedRoot = path.resolve(repoRoot);
  const candidates = new Set<string>([resolvedRoot]);
  for (const dir of await readWorkspacePackageDirs(resolvedRoot)) {
    candidates.add(dir);
  }
  const packagesDb = path.join(resolvedRoot, 'packages/db');
  if ((await statOrNull(packagesDb))?.isDirectory()) {
    candidates.add(packagesDb);
  }

  const found: ResolvedPrismaWorkspace[] = [];
  const seenSchemas = new Set<string>();
  for (const candidateDir of [...candidates].sort((a, b) => a.localeCompare(b))) {
    const schemaAbs = await detectSchemaPathInPackage(candidateDir);
    if (schemaAbs === null) continue;
    const normalizedSchema = await realpath(schemaAbs).catch(
      // tolerates: unreadable or dangling schema path falls back to resolved lexical path for deduplication.
      () => path.resolve(schemaAbs),
    );
    if (seenSchemas.has(normalizedSchema)) continue;
    seenSchemas.add(normalizedSchema);
    try {
      found.push(
        await resolveWorkspaceTarget({
          repoRoot: resolvedRoot,
          packageRoot: candidateDir,
          schemaAbsolutePath: schemaAbs,
        }),
      );
    } catch (error) {
      if (error instanceof CodedError && error.code === 'prisma-output-missing') {
        // tolerates: legacy schema without explicit output is skipped during discovery; explicit generate refuses it.
        continue;
      }
      throw error;
    }
  }

  return found;
}
