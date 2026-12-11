import { realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import {
  ambientEnvironmentWith,
  type CommandOutcome,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { isMissing, statOrNull } from '../../../src/fs-presence.ts';
import { nodeTargetRoot } from '../../../src/node-target-root.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import {
  DevStandRefusalCodeSchema,
  DevStandRunnerRefusal,
  isForbiddenShellExecutable,
} from './contract.ts';
import { hostExecutableLookup, rankedBunCandidates } from './executable.ts';
import { readDevStandHostDefaults } from './host-defaults.ts';

const DECLARATION_LOAD_TIMEOUT_MS = 30_000;
const DECLARATION_OUTPUT_MAX_BYTES = 2 * 1024 * 1024;
const SUBPROCESS_STREAM_MAX_BYTES = 256 * 1024;

const RepoTsconfigSchema = z
  .object({
    compilerOptions: z
      .object({
        baseUrl: z.string().optional(),
        paths: z.record(z.string(), z.array(z.string())).optional(),
      })
      .optional(),
  })
  .loose();

/**
 * Minimal self-contained fallback module for `stitchdevkit/release/dev-stand` when a repository
 * runs a filtered monorepo install (or has no root `node_modules/stitchdevkit`). The parent
 * process validates the returned object against the full `DevStandDeclarationSchema`.
 */
const FALLBACK_DEV_STAND_MODULE_SOURCE = [
  'export class DevStandRunnerRefusal extends Error {',
  '  constructor(code, message, options) {',
  '    super(options?.preserveMessage ? message : code + ": " + message, options);',
  "    this.name = 'DevStandRunnerRefusal';",
  '    this.code = code;',
  '  }',
  '}',
  'export function defineDevStand(input) {',
  '  return input;',
  '}',
  'export function resolveDevStandRoleUnit(standId, role) {',
  '  return role?.unit ?? (standId + "-" + role?.id + "-dev.service");',
  '}',
  '',
].join('\n');

/** Locate the nearest ancestor `node_modules/stitchdevkit/package.json`, or `null` when absent. */
export async function findInstalledDevkitManifest(
  startDir: string,
): Promise<string | null> {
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

const SubprocessDeclarationSuccessSchema = z.strictObject({
  ok: z.literal(true),
  found: z.boolean(),
  declaration: z.unknown(),
});

const SubprocessDeclarationFailureSchema = z.strictObject({
  ok: z.literal(false),
  refusalCode: z.string().nullable(),
  message: z.string(),
});

type SubprocessDeclarationResult = z.infer<typeof SubprocessDeclarationResultSchema>;

const SubprocessDeclarationResultSchema = z.discriminatedUnion('ok', [
  SubprocessDeclarationSuccessSchema,
  SubprocessDeclarationFailureSchema,
]);

/**
 * The loader program: it imports the declaration once and writes what it exported, or why it
 * could not, to a file, because the declaration owns the subprocess's standard output.
 */
const DECLARATION_LOADER_SCRIPT = [
  "import { writeFileSync } from 'node:fs';",
  "import { pathToFileURL } from 'node:url';",
  'const configFile = process.env.DEVKIT_DEV_STAND_CONFIG_FILE;',
  'const outputFile = process.env.DEVKIT_DEV_STAND_OUTPUT_FILE;',
  'delete process.env.DEVKIT_DEV_STAND_CONFIG_FILE;',
  'delete process.env.DEVKIT_DEV_STAND_OUTPUT_FILE;',
  "if (!configFile || !outputFile) throw new Error('missing loader file paths');",
  'try {',
  '  const loaded = await import(pathToFileURL(configFile).href);',
  "  const hasDefault = loaded && typeof loaded === 'object' && 'default' in loaded && loaded.default !== undefined;",
  "  const hasNamed = loaded && typeof loaded === 'object' && 'devStand' in loaded && loaded.devStand !== undefined;",
  '  const found = Boolean(hasDefault || hasNamed);',
  '  const rawDeclaration = hasDefault ? loaded.default : hasNamed ? loaded.devStand : null;',
  "  const declaration = rawDeclaration && typeof rawDeclaration === 'object' && rawDeclaration.kind === 'devkit-app/v1' && rawDeclaration.roles && typeof rawDeclaration.roles === 'object' ? { ...rawDeclaration, roles: Object.fromEntries(Object.entries(rawDeclaration.roles).map(([id, role]) => { if (!role || typeof role !== 'object') return [id, role]; const { probes: _probes, ...rest } = role; return [id, rest]; })) } : rawDeclaration;",
  '  writeFileSync(outputFile, JSON.stringify({ ok: true, found, declaration }), "utf8");',
  '} catch (error) {',
  '  const refusalCode =',
  "    error instanceof Error && error.name === 'DevStandRunnerRefusal' && 'code' in error && typeof error.code === 'string'",
  '      ? error.code',
  '      : null;',
  '  const message = error instanceof Error ? error.message : String(error);',
  '  writeFileSync(outputFile, JSON.stringify({ ok: false, refusalCode, message }), "utf8");',
  '  process.exitCode = 1;',
  '}',
  '/* The result is on disk: a handle the declaration left open (a timer, a client) must not hold the loader until its deadline. */',
  'process.exit(process.exitCode ?? 0);',
].join('\n');

async function isUsableBunExecutable(
  candidate: string,
  selfRealPath: string | null,
): Promise<boolean> {
  if (!path.isAbsolute(candidate) || isForbiddenShellExecutable(candidate)) return false;
  try {
    const info = await stat(candidate);
    if (!info.isFile() || (info.mode & 0o111) === 0) return false;
    const resolved = await realpath(candidate);
    if (isForbiddenShellExecutable(resolved)) return false;
    if (selfRealPath !== null && resolved === selfRealPath) return false;
    return true;
  } catch {
    // tolerates: absent, unreadable, or broken bun candidate yields to the next ranked path.
    return false;
  }
}

/**
 * The bun that evaluates a repository's `devkit.dev.ts`: the first usable one of the list a role's
 * `bun` is chosen from (`rankedBunCandidates`), so the declaration and its units run the same
 * runtime. The compiled `devkit-dev` itself is never taken for bun, and a named bun that cannot
 * run is refused by name instead of quietly replaced.
 */
export async function resolveBunForDeclarationLoader(input: {
  bunPath?: string;
  policyDir?: string;
  pathEnv?: string;
  which?: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
}): Promise<string> {
  const selfIsCompiled = import.meta.url.includes('$bunfs');
  let selfRealPath: string | null = null;
  if (selfIsCompiled) {
    try {
      selfRealPath = await realpath(process.execPath);
    } catch {
      // tolerates: unresolvable execPath falls back to raw process.execPath self-guard.
      selfRealPath = process.execPath;
    }
  }

  const policyDir = input.policyDir ?? path.join(nodeTargetRoot(), 'etc/stitchdevkit');
  let hostDefaults: Awaited<ReturnType<typeof readDevStandHostDefaults>> = null;
  try {
    hostDefaults = await readDevStandHostDefaults(policyDir);
  } catch {
    // tolerates: malformed host defaults are refused by the command's own policy check, while down/logs still need bun to load the declaration.
    hostDefaults = null;
  }
  const bunPath = input.bunPath ?? hostDefaults?.bunPath;
  const pathEnv = input.pathEnv ?? Bun.env.PATH;
  const lookup = hostExecutableLookup({
    ...(input.which !== undefined ? { which: input.which } : {}),
    ...(input.whichAll !== undefined ? { whichAll: input.whichAll } : {}),
    pathEnv,
  });
  let candidates: string[] = [];
  try {
    candidates = rankedBunCandidates({
      ...(bunPath !== undefined ? { bunPath } : {}),
      ...lookup,
      ...(hostDefaults?.preferredBinDirs !== undefined
        ? { preferredBinDirs: hostDefaults.preferredBinDirs }
        : {}),
    });
  } catch (error) {
    if (bunPath !== undefined) throw error;
    // tolerates: no bun anywhere is the refusal below, which says how to provide one.
  }
  if (selfIsCompiled)
    candidates = candidates.filter((candidate) => candidate !== process.execPath);

  for (const candidate of candidates) {
    if (await isUsableBunExecutable(candidate, selfRealPath)) return candidate;
  }

  throw new DevStandRunnerRefusal(
    'dev-stand-executable-unsafe',
    bunPath !== undefined
      ? `bun ${bunPath} cannot run devkit.dev.ts: it is not an executable file, or it is this devkit-dev`
      : 'cannot find a bun executable to load devkit.dev.ts from the global host command; install bun on PATH, pass --bun-path, or configure bunPath in dev-stand-defaults.json',
  );
}

/**
 * A dev stand name the declaration asked of the release barrel, which no longer holds them: the
 * name, from Bun's link error, or `null` for any other failure.
 */
function devStandNameAskedOfTheBarrel(message: string): string | null {
  const match =
    /^Export named '([A-Za-z_$][\w$]*)' not found in module '[^']*[\\/]release[\\/]src[\\/]index\.[jt]s'/.exec(
      message,
    );
  const name = match?.[1];
  return name?.includes('DevStand') ? name : null;
}

/** A dev stand name the declaration imports, and the specifier that imports it as it is written. */
interface MovedImport {
  name: string;
  specifier: string;
}

/**
 * Every dev stand name the declaration imports from the release barrel, the one Bun named first.
 * Bun's link error stops at the first missing export, so the replacement line is read from the
 * source: one line that names them all is one edit, not one per name. Each specifier keeps its
 * local name and whether it is a type (`renderDevStandPlan as render`, `type DevStandDeclaration`),
 * so the line pasted as it is leaves the declaration's own names defined.
 */
async function devStandImportsFromTheBarrel(
  configFile: string,
  named: string,
): Promise<MovedImport[]> {
  let source: string;
  try {
    source = await Bun.file(configFile).text();
  } catch {
    // tolerates: a declaration that cannot be read again; the name Bun gave is still the answer.
    return [{ name: named, specifier: named }];
  }
  const moved = new Map<string, string>();
  for (const statement of source.matchAll(
    /\bimport\s+(type\s+)?\{([^}]*)\}\s*from\s*['"]stitchdevkit\/release['"]/gu,
  ))
    for (const written of (statement[2] ?? '').split(',')) {
      const specifier = written.trim().replace(/\s+/gu, ' ');
      const name = specifier.replace(/^type /u, '').split(' as ')[0] ?? '';
      if (!name.includes('DevStand') || moved.has(name)) continue;
      const typeOnly = statement[1] !== undefined && !specifier.startsWith('type ');
      moved.set(name, typeOnly ? `type ${specifier}` : specifier);
    }
  if (!moved.has(named)) moved.set(named, named);
  const asked = moved.get(named) ?? named;
  return [
    { name: named, specifier: asked },
    ...[...moved]
      .filter(([name]) => name !== named)
      .map(([name, specifier]) => ({ name, specifier })),
  ];
}

/**
 * Evaluate a repository's `devkit.dev.ts`, once, inside an external `bun --no-env-file`
 * subprocess, so bare package imports resolve from the repository's own `node_modules` instead of
 * `/$bunfs/`. The declaration imports `stitchdevkit/release/dev-stand`, which reaches nothing else
 * of the release; one that still asks `stitchdevkit/release` for a dev stand name is refused with
 * the import to write.
 */
export async function loadDevStandModuleViaBunSubprocess(input: {
  projectRoot: string;
  configFile: string;
  bunExecutable: string;
  timeoutMs?: number;
}): Promise<{ found: boolean; candidate: unknown }> {
  const result = await evaluateDeclaration(input);
  if (!result.ok) {
    if (result.refusalCode !== null) {
      const refusalCode = DevStandRefusalCodeSchema.safeParse(result.refusalCode);
      if (refusalCode.success) {
        throw new DevStandRunnerRefusal(refusalCode.data, result.message, {
          preserveMessage: true,
        });
      }
    }
    const asked = devStandNameAskedOfTheBarrel(result.message);
    if (asked !== null) {
      const moved = await devStandImportsFromTheBarrel(input.configFile, asked);
      const names = moved.map((entry) => entry.name).join(', ');
      const specifiers = moved.map((entry) => entry.specifier).join(', ');
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `${input.configFile} imports ${names} from 'stitchdevkit/release', which no longer exports the dev stand declaration; import ${moved.length === 1 ? 'it' : 'them'} from 'stitchdevkit/release/dev-stand': import { ${specifiers} } from 'stitchdevkit/release/dev-stand';`,
      );
    }
    if (/Cannot find (?:package|module) ['"]stitchdevkit/u.test(result.message)) {
      const moved = await devStandImportsFromTheBarrel(input.configFile, '');
      const realMoved = moved.filter((entry) => entry.name.length > 0);
      if (realMoved.length > 0) {
        const names = realMoved.map((entry) => entry.name).join(', ');
        const specifiers = realMoved.map((entry) => entry.specifier).join(', ');
        throw new DevStandRunnerRefusal(
          'dev-stand-declaration-invalid',
          `${input.configFile} imports ${names} from 'stitchdevkit/release', which no longer exports the dev stand declaration; import ${realMoved.length === 1 ? 'it' : 'them'} from 'stitchdevkit/release/dev-stand': import { ${specifiers} } from 'stitchdevkit/release/dev-stand';`,
        );
      }
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `failed to load ${input.configFile}: ${result.message} (hint: import defineDevStand from 'stitchdevkit/release/dev-stand', or in filtered monorepos without root node_modules/stitchdevkit use a type-only import: import type { DevStandDeclarationInput } from 'stitchdevkit/release/dev-stand'; export default { ... } satisfies DevStandDeclarationInput;)`,
      );
    }
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `failed to load ${input.configFile}: ${result.message}`,
    );
  }
  return {
    found: result.found,
    candidate: result.found ? result.declaration : undefined,
  };
}

/**
 * When no `node_modules/stitchdevkit` exists in the declaration's ancestry (for instance under
 * `bun install --filter ...` in a monorepo), emit a scratch `--tsconfig-override` mapping
 * `stitchdevkit/release/dev-stand` to a self-contained fallback module while preserving any
 * existing path aliases declared in the repository's own `tsconfig.json`.
 */
async function prepareFilteredMonorepoTsconfig(input: {
  scratchRoot: string;
  projectRoot: string;
  configFile: string;
}): Promise<string | null> {
  if ((await findInstalledDevkitManifest(path.dirname(input.configFile))) !== null) {
    return null;
  }
  const fallbackModule = path.join(input.scratchRoot, 'dev-stand-fallback.mjs');
  await writeFile(fallbackModule, FALLBACK_DEV_STAND_MODULE_SOURCE, 'utf8');

  const paths: Record<string, string[]> = {};
  const repoTsconfigPath = path.join(input.projectRoot, 'tsconfig.json');
  const hasRepoTsconfig = (await statOrNull(repoTsconfigPath))?.isFile() ?? false;
  if (hasRepoTsconfig) {
    try {
      const parsedRaw: unknown = Bun.JSONC.parse(await Bun.file(repoTsconfigPath).text());
      const parsed = RepoTsconfigSchema.safeParse(parsedRaw);
      if (parsed.success && parsed.data.compilerOptions?.paths !== undefined) {
        const baseDir = path.resolve(
          input.projectRoot,
          parsed.data.compilerOptions.baseUrl ?? '.',
        );
        for (const [alias, targets] of Object.entries(
          parsed.data.compilerOptions.paths,
        )) {
          paths[alias] = targets.map((target) =>
            path.isAbsolute(target) ? target : path.resolve(baseDir, target),
          );
        }
      }
    } catch {
      // tolerates: malformed or unreadable repository tsconfig.json still receives the dev-stand fallback mapping.
    }
  }
  paths['stitchdevkit/release/dev-stand'] = [fallbackModule];

  const tsconfigFile = path.join(input.scratchRoot, 'tsconfig.json');
  await writeFile(
    tsconfigFile,
    `${JSON.stringify(
      {
        ...(hasRepoTsconfig ? { extends: repoTsconfigPath } : {}),
        compilerOptions: { paths },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return tsconfigFile;
}

/** One evaluation of the declaration in its own `bun` process, and the result it wrote. */
async function evaluateDeclaration(input: {
  projectRoot: string;
  configFile: string;
  bunExecutable: string;
  timeoutMs?: number;
}): Promise<SubprocessDeclarationResult> {
  const timeoutMs = input.timeoutMs ?? DECLARATION_LOAD_TIMEOUT_MS;
  return withRunScratch({ prefix: 'devkit-dev-load' }, async (scratch) => {
    const outputFile = path.join(scratch.root, 'declaration.json');
    const fallbackTsconfig = await prepareFilteredMonorepoTsconfig({
      scratchRoot: scratch.root,
      projectRoot: input.projectRoot,
      configFile: input.configFile,
    });
    const argv: [string, ...string[]] = [
      input.bunExecutable,
      '--no-env-file',
      ...(fallbackTsconfig !== null ? ['--tsconfig-override', fallbackTsconfig] : []),
      '-e',
      DECLARATION_LOADER_SCRIPT,
    ];
    let outcome: CommandOutcome;
    try {
      outcome = await runFiniteCommand({
        argv,
        cwd: input.projectRoot,
        environment: ambientEnvironmentWith({
          DEVKIT_DEV_STAND_CONFIG_FILE: input.configFile,
          DEVKIT_DEV_STAND_OUTPUT_FILE: outputFile,
        }),
        timeoutMs,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: SUBPROCESS_STREAM_MAX_BYTES } },
      });
    } catch (error) {
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `failed to load ${input.configFile}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    let rawBytes: Buffer | null = null;
    try {
      rawBytes = await readBoundedRegularBytes(outputFile, DECLARATION_OUTPUT_MAX_BYTES, {
        singleLink: true,
      });
    } catch (error) {
      if (!isMissing(error)) {
        throw new DevStandRunnerRefusal(
          'dev-stand-declaration-invalid',
          `failed to read evaluated declaration for ${input.configFile}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }

    if (rawBytes === null) {
      const stderr = commandText(outcome, 'stderr', { trim: true });
      const stdout = commandText(outcome, 'stdout', { trim: true });
      const detail =
        stderr ||
        stdout ||
        `bun exited with status ${outcome.exitCode ?? outcome.signal ?? 'unknown'}`;
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `failed to load ${input.configFile}: ${detail}`,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes));
    } catch (error) {
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `failed to decode evaluated declaration for ${input.configFile}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    const parsed = SubprocessDeclarationResultSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `failed to decode evaluated declaration for ${input.configFile}: unexpected loader payload`,
      );
    }
    return parsed.data;
  });
}
