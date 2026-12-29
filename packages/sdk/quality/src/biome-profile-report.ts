import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { NativeCommandError, runNativeCommand } from 'stitchkit/process';
import { z } from 'zod';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import {
  type BiomeProfile,
  biomeProfileConfig,
  biomeProfileDelta,
  biomeProfileRules,
  nextBiomeProfile,
} from './biome-profile.ts';
import { readJsoncState } from './jsonc.ts';

const BiomeReportSchema = z.object({
  summary: z.object({
    errors: z.number(),
    warnings: z.number(),
  }),
  diagnostics: z.array(
    z.object({
      category: z.string().optional(),
      location: z.object({ path: z.string().optional() }).optional(),
    }),
  ),
});

const ConsumerBiomeFilesSchema = z.looseObject({
  includes: z.array(z.string()).optional(),
  ignoreUnknown: z.boolean().optional(),
  maxSize: z.number().optional(),
  experimentalScannerIgnores: z.array(z.string()).optional(),
});

const ConsumerBiomeVcsSchema = z.looseObject({
  enabled: z.boolean().optional(),
  clientKind: z.string().optional(),
  useIgnoreFile: z.boolean().optional(),
  root: z.string().optional(),
  defaultBranch: z.string().optional(),
});

const ConsumerBiomeConfigSchema = z.looseObject({
  extends: z.union([z.string(), z.array(z.string())]).optional(),
  files: ConsumerBiomeFilesSchema.optional(),
  vcs: ConsumerBiomeVcsSchema.optional(),
  css: z
    .looseObject({
      parser: z.looseObject({ tailwindDirectives: z.boolean().optional() }).optional(),
    })
    .optional(),
});

interface ConsumerBiomeScope {
  files: {
    includes?: string[];
    ignoreUnknown?: boolean;
    maxSize?: number;
    experimentalScannerIgnores?: string[];
  };
  vcs: {
    enabled?: boolean;
    clientKind?: string;
    useIgnoreFile?: boolean;
    root?: string;
    defaultBranch?: string;
  };
  tailwindDirectives?: boolean;
}

interface BiomeProfileReport {
  current: BiomeProfile;
  next: BiomeProfile | null;
  addedRules: string[];
  violations: number;
  files: string[];
  observedRules: string[];
  wrote: boolean;
}

/** Ten minutes: a profile report lints the whole tree, once per operator command. */
const BIOME_REPORT_TIMEOUT_MS = 600_000;
/** The JSON report lists one diagnostic per violation; 64 MiB covers a tree that opens tens of thousands. */
const BIOME_REPORT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const TAILWIND_PRESET = `${DEVKIT_PACKAGE_NAME}/quality/biome-tailwind`;

function projectBiomeBinary(root: string): string | null {
  const candidate = join(root, 'node_modules', '.bin', 'biome');
  return existsSync(candidate) ? candidate : null;
}

function relativeConfigSpecifier(fromDirectory: string, targetFile: string): string {
  const raw = relative(fromDirectory, targetFile).replaceAll('\\', '/');
  return raw.startsWith('./') || raw.startsWith('../') ? raw : `./${raw}`;
}

function isRelativeExtend(entry: string): boolean {
  return entry.startsWith('./') || entry.startsWith('../');
}

function extendsList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function readConsumerScopeFromParsed(
  absolute: string,
  value: unknown,
  tailwindConfigPath: string,
  activeStack: Set<string>,
): ConsumerBiomeScope {
  const parsed = ConsumerBiomeConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `Consumer Biome configuration is invalid: ${absolute}: ${parsed.error.message}`,
    );
  }

  const merged: ConsumerBiomeScope = { files: {}, vcs: {} };
  for (const entry of extendsList(parsed.data.extends)) {
    if (entry === TAILWIND_PRESET) {
      merged.tailwindDirectives = true;
      continue;
    }
    if (!isRelativeExtend(entry)) continue;
    const extendedPath = resolve(dirname(absolute), entry);
    if (extendedPath === tailwindConfigPath) {
      merged.tailwindDirectives = true;
      continue;
    }
    const base = readConsumerScopeFromFile(extendedPath, tailwindConfigPath, activeStack);
    merged.files = { ...merged.files, ...base.files };
    merged.vcs = { ...merged.vcs, ...base.vcs };
    if (base.tailwindDirectives !== undefined) {
      merged.tailwindDirectives = base.tailwindDirectives;
    }
  }

  if (parsed.data.files) {
    const { includes, ignoreUnknown, maxSize, experimentalScannerIgnores } =
      parsed.data.files;
    if (includes !== undefined) merged.files.includes = includes;
    if (ignoreUnknown !== undefined) merged.files.ignoreUnknown = ignoreUnknown;
    if (maxSize !== undefined) merged.files.maxSize = maxSize;
    if (experimentalScannerIgnores !== undefined) {
      merged.files.experimentalScannerIgnores = experimentalScannerIgnores;
    }
  }
  if (parsed.data.vcs) {
    const { enabled, clientKind, useIgnoreFile, root, defaultBranch } = parsed.data.vcs;
    if (enabled !== undefined) merged.vcs.enabled = enabled;
    if (clientKind !== undefined) merged.vcs.clientKind = clientKind;
    if (useIgnoreFile !== undefined) merged.vcs.useIgnoreFile = useIgnoreFile;
    if (root !== undefined) merged.vcs.root = root;
    if (defaultBranch !== undefined) merged.vcs.defaultBranch = defaultBranch;
  }
  if (parsed.data.css?.parser?.tailwindDirectives !== undefined) {
    merged.tailwindDirectives = parsed.data.css.parser.tailwindDirectives;
  }
  return merged;
}

function readConsumerScopeFromFile(
  configPath: string,
  tailwindConfigPath: string,
  activeStack: Set<string>,
): ConsumerBiomeScope {
  const absolute = resolve(configPath);
  if (activeStack.has(absolute)) return { files: {}, vcs: {} };
  activeStack.add(absolute);
  try {
    const read = readJsoncState(absolute);
    if (read.status === 'absent') {
      throw new Error(`Consumer Biome configuration extends missing file: ${absolute}`);
    }
    if (read.status === 'malformed') {
      throw new Error(`Consumer Biome configuration is malformed: ${absolute}`);
    }
    return readConsumerScopeFromParsed(
      absolute,
      read.value,
      tailwindConfigPath,
      activeStack,
    );
  } finally {
    activeStack.delete(absolute);
  }
}

function readConsumerBiomeScope(
  root: string,
  packageRoot: string,
): ConsumerBiomeScope | null {
  const tailwindConfigPath = resolve(packageRoot, 'configs', 'biome-tailwind.json');
  for (const filename of ['biome.json', 'biome.jsonc']) {
    const candidate = resolve(join(root, filename));
    const read = readJsoncState(candidate);
    if (read.status === 'absent') continue;
    if (read.status === 'malformed') {
      throw new Error(`Consumer Biome configuration is malformed: ${candidate}`);
    }
    const activeStack = new Set<string>([candidate]);
    return readConsumerScopeFromParsed(
      candidate,
      read.value,
      tailwindConfigPath,
      activeStack,
    );
  }
  return null;
}

function buildProfileConfigDocument(input: {
  root: string;
  targetConfigPath: string;
  tempFileName: string;
  scope: ConsumerBiomeScope;
}): Record<string, unknown> {
  const selfExclude = `!!${input.tempFileName}`;
  const includes =
    input.scope.files.includes === undefined
      ? ['**', selfExclude]
      : input.scope.files.includes.length === 0
        ? []
        : [...input.scope.files.includes, selfExclude];
  const files = {
    ...input.scope.files,
    includes,
  };
  const hasVcs = Object.keys(input.scope.vcs).length > 0;
  return {
    root: true,
    extends: [relativeConfigSpecifier(input.root, input.targetConfigPath)],
    files,
    ...(hasVcs ? { vcs: input.scope.vcs } : {}),
    ...(input.scope.tailwindDirectives
      ? { css: { parser: { tailwindDirectives: true } } }
      : {}),
  };
}

async function runBiome(argv: string[], cwd: string) {
  const [executable, ...args] = argv;
  if (executable === undefined) throw new Error('Biome command must name an executable');
  try {
    return await runNativeCommand({
      executable,
      args,
      cwd,
      envPolicy: 'ambient',
      descendants: 'terminate-after-leader',
      timeoutMs: BIOME_REPORT_TIMEOUT_MS,
      capture: true,
      maxOutputBytes: BIOME_REPORT_MAX_OUTPUT_BYTES,
    });
  } catch (error) {
    if (error instanceof NativeCommandError)
      throw new Error(`Biome profile report did not complete: ${error.message}`, {
        cause: error,
      });
    throw error;
  }
}

export async function inspectNextBiomeProfile(input: {
  root: string;
  packageRoot: string;
  current: BiomeProfile;
  paths: string[];
  write: boolean;
  biomeBinary?: string;
}): Promise<BiomeProfileReport> {
  const next = nextBiomeProfile(input.current);
  if (next === null) {
    return {
      current: input.current,
      next,
      addedRules: [],
      violations: 0,
      files: [],
      observedRules: [],
      wrote: false,
    };
  }
  const biome = input.biomeBinary ?? projectBiomeBinary(input.root) ?? Bun.which('biome');
  if (!biome) {
    throw new Error(
      `Biome executable not found at ${join(input.root, 'node_modules', '.bin', 'biome')} or on PATH`,
    );
  }
  const coreRules = biomeProfileRules(input.packageRoot, 'core').filter(
    (rule) => !rule.startsWith('preset:'),
  );
  const targetConfigPath = biomeProfileConfig(input.packageRoot, next);
  /*
   * The configuration stands in the project even when the project has none of its own. Biome reads the
   * whole project around the configuration it is given: started with the one inside this package, it
   * walked what stands around the package and failed on a directory another account keeps closed there.
   */
  const tempFileName = `.devkit-policy-profile-${process.pid}-${randomUUID()}.json`;
  const configPath = join(input.root, tempFileName);
  const document = buildProfileConfigDocument({
    root: input.root,
    targetConfigPath,
    tempFileName,
    scope: readConsumerBiomeScope(input.root, input.packageRoot) ?? {
      files: {},
      vcs: {},
    },
  });
  let result: Awaited<ReturnType<typeof runBiome>>;
  try {
    await writeFile(configPath, `${JSON.stringify(document, null, 2)}\n`);
    result = await runBiome(
      [
        biome,
        'lint',
        '--reporter=json',
        `--config-path=${configPath}`,
        ...coreRules.map((rule) => `--skip=${rule}`),
        ...(input.write ? ['--write'] : []),
        ...input.paths,
      ],
      input.root,
    );
  } finally {
    await rm(configPath, { force: true });
  }
  const exitCode = result.exitCode;
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `Biome profile report was unreadable (exit ${exitCode}): ${stderr.trim() || (error instanceof Error ? error.message : String(error))}`,
      { cause: error },
    );
  }
  const parsed = BiomeReportSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error(
      `Biome profile report was unreadable (exit ${exitCode}): ${stderr.trim() || parsed.error.message}`,
    );
  }
  const files = new Set<string>();
  const observedRules = new Set<string>();
  for (const diagnostic of parsed.data.diagnostics) {
    if (diagnostic.location?.path) {
      files.add(resolve(input.root, diagnostic.location.path));
    }
    if (diagnostic.category?.startsWith('lint/')) {
      observedRules.add(diagnostic.category.slice('lint/'.length));
    }
  }
  return {
    current: input.current,
    next,
    addedRules: biomeProfileDelta(input.packageRoot, input.current, next),
    violations: parsed.data.summary.errors + parsed.data.summary.warnings,
    files: [...files].sort(),
    observedRules: [...observedRules].sort(),
    wrote: input.write,
  };
}

export function describeBiomeProfileReport(report: BiomeProfileReport): string {
  if (report.next === null) return `✅ Biome profile ${report.current} is terminal`;
  const action = report.wrote ? 'safe fixes applied' : 'read-only';
  return [
    `Biome profile ${report.current} → ${report.next} (${action})`,
    `adds ${report.addedRules.length}: ${report.addedRules.join(', ')}`,
    `opens ${report.violations} violation(s) in ${report.files.length} file(s)`,
    ...(report.observedRules.length > 0
      ? [`observed: ${report.observedRules.join(', ')}`]
      : []),
    ...report.files.map((file) => `  ${file}`),
  ].join('\n');
}
