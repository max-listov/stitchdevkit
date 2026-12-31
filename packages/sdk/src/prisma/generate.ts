import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { CodedError } from '../coded-error.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../command.ts';
import {
  ignoreMissing,
  lstatOrNull,
  readDirentsOrNull,
  readTextOrNull,
  statOrNull,
} from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { openGeneratedDirectory, writeGeneratedFile } from '../project-file.ts';
import {
  generatorPackageNames,
  type ResolvedPrismaWorkspace,
  resolvePrismaWorkspace,
} from './schema-inspect.ts';
import {
  computePrismaInputDigest,
  computePrismaOutputDigest,
  PRISMA_FINGERPRINT_FILENAME,
  type PrismaFingerprint,
  PrismaFingerprintSchema,
  planPrismaClientSync,
} from './sync-plan.ts';

const PRISMA_GENERATE_TIMEOUT_MS = 120_000;
const PRISMA_GENERATE_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const Sha256HexPattern = /^[a-f0-9]{64}$/u;

export const DevkitPrismaGenerateOutputSchema = z.strictObject({
  schema: z.literal('devkit-prisma-generate/v1'),
  mode: z.enum(['generate', 'check']),
  status: z.enum(['current', 'generated', 'stale', 'missing']),
  packageRoot: z.string().min(1),
  schemaPath: z.string().min(1),
  outputDirs: z.array(z.string().min(1)).min(1),
  inputDigest: z.string().regex(Sha256HexPattern),
  outputDigest: z.string().regex(Sha256HexPattern).nullable(),
  written: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  reason: z.string().min(1).optional(),
});

export type DevkitPrismaGenerateOutput = z.infer<typeof DevkitPrismaGenerateOutputSchema>;

export interface GeneratePrismaClientInput {
  readonly cwd: string;
  readonly schema?: string;
  readonly config?: string;
  readonly check?: boolean;
  readonly force?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function toPosix(value: string): string {
  return value.replaceAll('\\', '/');
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveInstalledPackageVersion(
  packageName: string,
  startDir: string,
  stopDir: string,
): Promise<string> {
  let current = path.resolve(startDir);
  for (;;) {
    const manifestPath = path.join(current, 'node_modules', packageName, 'package.json');
    const raw = await readTextOrNull(manifestPath);
    if (raw !== null) {
      const parsed = parseJsonOrNull(raw);
      const version =
        typeof parsed === 'object' && parsed !== null
          ? Reflect.get(parsed, 'version')
          : undefined;
      if (typeof version === 'string' && version.length > 0) return version;
    }
    if (current === stopDir) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return 'uninstalled';
}

async function readTsconfigChain(
  packageRoot: string,
  repoRoot: string,
): Promise<Map<string, Uint8Array>> {
  const collected = new Map<string, Uint8Array>();
  let currentPath: string | null = path.join(packageRoot, 'tsconfig.json');
  for (let depth = 0; depth < 4 && currentPath !== null; depth += 1) {
    if (!isInside(repoRoot, currentPath)) break;
    const info = await statOrNull(currentPath);
    if (!info?.isFile()) break;
    const key = toPosix(path.relative(repoRoot, currentPath));
    if (collected.has(key)) break;
    const bytes = new Uint8Array(await readFile(currentPath));
    collected.set(key, bytes);

    const parsed = parseJsonOrNull(new TextDecoder().decode(bytes));
    const extendsField =
      typeof parsed === 'object' && parsed !== null
        ? Reflect.get(parsed, 'extends')
        : undefined;
    if (typeof extendsField === 'string' && extendsField.startsWith('.')) {
      const rawNext = path.resolve(path.dirname(currentPath), extendsField);
      currentPath = rawNext.endsWith('.json') ? rawNext : `${rawNext}.json`;
    } else {
      currentPath = null;
    }
  }
  return collected;
}

async function readPackageType(packageRoot: string): Promise<string | null> {
  const raw = await readTextOrNull(path.join(packageRoot, 'package.json'));
  if (raw === null) return null;
  const parsed = parseJsonOrNull(raw);
  const value =
    typeof parsed === 'object' && parsed !== null
      ? Reflect.get(parsed, 'type')
      : undefined;
  return typeof value === 'string' ? value : null;
}

async function collectOutputFiles(directory: string): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  const walk = async (dir: string): Promise<void> => {
    const entries = await readDirentsOrNull(dir);
    for (const entry of entries ?? []) {
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(directory, full));
      if (rel === PRISMA_FINGERPRINT_FILENAME) continue;
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        files.set(rel, new Uint8Array(await readFile(full)));
      }
    }
  };
  await walk(directory);
  return files;
}

async function readStoredFingerprint(
  outputDir: string,
): Promise<PrismaFingerprint | null> {
  const raw = await readTextOrNull(path.join(outputDir, PRISMA_FINGERPRINT_FILENAME));
  if (raw === null) return null;
  const parsed = PrismaFingerprintSchema.safeParse(parseJsonOrNull(raw));
  return parsed.success ? parsed.data : null;
}

async function findPrismaExecutable(
  packageRoot: string,
  repoRoot: string,
): Promise<{ readonly executable: string; readonly binDirs: string[] }> {
  const binDirs: string[] = [];
  let prismaBin: string | null = null;
  let current = path.resolve(packageRoot);
  for (;;) {
    const binDir = path.join(current, 'node_modules/.bin');
    if ((await statOrNull(binDir))?.isDirectory()) {
      binDirs.push(binDir);
      if (prismaBin === null) {
        const candidate = path.join(binDir, 'prisma');
        if ((await lstatOrNull(candidate)) !== null) prismaBin = candidate;
      }
    }
    if (current === repoRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (prismaBin === null) {
    throw new CodedError(
      'prisma-binary-not-found',
      `Could not find node_modules/.bin/prisma under ${packageRoot} (or ${repoRoot}); run bun install first`,
    );
  }
  return { executable: prismaBin, binDirs };
}

function requiredNestingDepth(relativePaths: readonly string[]): number {
  let maxUp = 0;
  for (const rel of relativePaths) {
    let depth = 0;
    for (const segment of toPosix(rel).split('/')) {
      if (segment === '..') {
        depth += 1;
        if (depth > maxUp) maxUp = depth;
      } else if (segment !== '.' && segment !== '') {
        depth = Math.max(0, depth - 1);
      }
    }
  }
  return maxUp;
}

async function pruneEmptyDirectories(rootDir: string, dir: string): Promise<void> {
  if (dir === rootDir || !isInside(rootDir, dir)) return;
  const entries = await readDirentsOrNull(dir);
  if (entries !== null && entries.length === 0) {
    await rm(dir, { recursive: true, force: true }).catch(
      ignoreMissing(`empty generated directory ${dir}`),
    );
    await pruneEmptyDirectories(rootDir, path.dirname(dir));
  }
}

async function checkFreshness(input: {
  readonly workspace: ResolvedPrismaWorkspace;
  readonly inputDigest: string;
}): Promise<{
  readonly fresh: boolean;
  readonly status: 'current' | 'missing' | 'stale';
  readonly reason?: string;
  readonly currentByOutput: Map<string, Map<string, Uint8Array>>;
  readonly combinedOutputDigest: string | null;
  readonly totalFiles: number;
}> {
  const currentByOutput = new Map<string, Map<string, Uint8Array>>();
  let totalFiles = 0;
  let lastDigest: string | null = null;
  let failureStatus: 'missing' | 'stale' | null = null;
  let failureReason: string | undefined;

  for (const outputDir of input.workspace.outputDirs) {
    const files = await collectOutputFiles(outputDir);
    currentByOutput.set(outputDir, files);
    totalFiles += files.size;
    const stored = await readStoredFingerprint(outputDir);
    if (files.size === 0) {
      failureStatus ??= 'missing';
      failureReason ??= `Generated Prisma client is missing in ${toPosix(path.relative(input.workspace.packageRoot, outputDir))}`;
      continue;
    }
    const actualOutputDigest = computePrismaOutputDigest(files);
    lastDigest = actualOutputDigest;
    if (stored === null) {
      failureStatus ??= 'missing';
      failureReason ??= `Fingerprint ${PRISMA_FINGERPRINT_FILENAME} is missing or invalid in ${toPosix(path.relative(input.workspace.packageRoot, outputDir))}`;
      continue;
    }
    if (stored.inputDigest !== input.inputDigest) {
      failureStatus ??= 'stale';
      failureReason ??=
        'Prisma schema, generator versions, or tsconfig changed since last generation';
      continue;
    }
    if (stored.outputDigest !== actualOutputDigest) {
      failureStatus ??= 'stale';
      failureReason ??= 'Generated Prisma client files differ from recorded fingerprint';
    }
  }

  if (failureStatus !== null) {
    return {
      fresh: false,
      status: failureStatus,
      ...(failureReason !== undefined ? { reason: failureReason } : {}),
      currentByOutput,
      combinedOutputDigest: lastDigest,
      totalFiles,
    };
  }

  return {
    fresh: true,
    status: 'current',
    currentByOutput,
    combinedOutputDigest: lastDigest,
    totalFiles,
  };
}

/**
 * Generate or verify the Prisma client with a gitignored fingerprint inside the output directory
 * and watch-safe atomic file replacement from a scratch staging directory.
 */
export async function generatePrismaClient(
  input: GeneratePrismaClientInput,
): Promise<DevkitPrismaGenerateOutput> {
  const workspace = await resolvePrismaWorkspace({
    cwd: input.cwd,
    ...(input.schema !== undefined ? { schema: input.schema } : {}),
    ...(input.config !== undefined ? { config: input.config } : {}),
  });

  const schemaFileBytes = new Map<string, Uint8Array>();
  for (const relativeFile of workspace.schemaFiles) {
    schemaFileBytes.set(
      relativeFile,
      new Uint8Array(await readFile(path.join(workspace.packageRoot, relativeFile))),
    );
  }

  const generatorVersions: Record<string, string> = {};
  for (const pkg of generatorPackageNames(workspace.generators)) {
    generatorVersions[pkg] = await resolveInstalledPackageVersion(
      pkg,
      workspace.packageRoot,
      workspace.repoRoot,
    );
  }

  const [tsconfigFiles, packageType] = await Promise.all([
    readTsconfigChain(workspace.packageRoot, workspace.repoRoot),
    readPackageType(workspace.packageRoot),
  ]);

  const inputDigest = computePrismaInputDigest({
    schemaFiles: schemaFileBytes,
    generatorVersions,
    tsconfigFiles,
    packageType,
  });

  const freshness = await checkFreshness({ workspace, inputDigest });
  const baseResult: Pick<
    DevkitPrismaGenerateOutput,
    'schema' | 'packageRoot' | 'schemaPath' | 'outputDirs' | 'inputDigest'
  > = {
    schema: 'devkit-prisma-generate/v1',
    packageRoot: workspace.packageRoot,
    schemaPath: workspace.schemaAbsolutePath,
    outputDirs: [...workspace.outputDirs],
    inputDigest,
  };

  if (input.check) {
    return DevkitPrismaGenerateOutputSchema.parse({
      ...baseResult,
      mode: 'check',
      status: freshness.status,
      outputDigest: freshness.combinedOutputDigest,
      written: 0,
      removed: 0,
      unchanged: freshness.totalFiles,
      ...(freshness.reason !== undefined ? { reason: freshness.reason } : {}),
    });
  }

  if (freshness.fresh && !input.force) {
    for (const outputDir of workspace.outputDirs) await openGeneratedDirectory(outputDir);
    return DevkitPrismaGenerateOutputSchema.parse({
      ...baseResult,
      mode: 'generate',
      status: 'current',
      outputDigest: freshness.combinedOutputDigest,
      written: 0,
      removed: 0,
      unchanged: freshness.totalFiles,
    });
  }

  const prismaExec = await findPrismaExecutable(
    workspace.packageRoot,
    workspace.repoRoot,
  );
  const cacheRoot = path.join(workspace.packageRoot, 'node_modules/.cache');
  const scratchRoot = path.join(
    cacheRoot,
    `devkit-prisma-${process.pid}-${randomUUID()}`,
  );
  const nestingDepth = requiredNestingDepth([
    workspace.schemaRelativePath,
    ...workspace.outputRelativeDirs,
  ]);
  const scratchWorkspace =
    nestingDepth === 0
      ? scratchRoot
      : path.join(
          scratchRoot,
          ...Array.from({ length: nestingDepth }, (_, i) => `d${i}`),
        );

  await mkdir(scratchWorkspace, { recursive: true });
  try {
    for (const relativeFile of workspace.schemaFiles) {
      const target = path.join(scratchWorkspace, relativeFile);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join(workspace.packageRoot, relativeFile), target);
    }

    const scratchConfigPath = path.join(scratchWorkspace, 'prisma.config.mjs');
    await writeFileAtomic(
      scratchConfigPath,
      `export default { schema: ${JSON.stringify(workspace.schemaRelativePath)} };\n`,
      { durability: 'none', mode: 0o600 },
    );

    const callerEnv = input.env ?? Bun.env;
    const mergedPath = [
      ...prismaExec.binDirs,
      ...(callerEnv.PATH ? [callerEnv.PATH] : []),
    ].join(path.delimiter);

    const outcome = await runFiniteCommand({
      argv: [prismaExec.executable, 'generate', '--config', scratchConfigPath],
      cwd: workspace.packageRoot,
      environment: ambientEnvironmentWithoutInspector({ PATH: mergedPath }, callerEnv),
      descendants: 'terminate-after-leader',
      timeoutMs: PRISMA_GENERATE_TIMEOUT_MS,
      output: { capture: { maxBytes: PRISMA_GENERATE_MAX_OUTPUT_BYTES } },
    });
    if (outcome.exitCode !== 0) {
      const stderr = commandText(outcome, 'stderr', { trim: true });
      const stdout = commandText(outcome, 'stdout', { trim: true });
      const detail =
        stderr || stdout || `exit ${outcome.exitCode ?? outcome.signal ?? 'unknown'}`;
      const prisma8Hint = detail.includes('CLI.V7_COMMAND')
        ? ' (devkit prisma generate targets Prisma 7 or earlier with @prisma/client; Prisma 8 removed `prisma generate` in favor of `prisma contract emit` with @prisma/orm-postgres — keep `prisma` on the same major as `@prisma/client`)'
        : '';
      throw new CodedError(
        'prisma-generate-failed',
        `prisma generate failed: ${detail}${prisma8Hint}`,
      );
    }

    let totalWritten = 0;
    let totalRemoved = 0;
    let totalUnchanged = 0;
    let finalOutputDigest: string | null = null;

    for (let index = 0; index < workspace.outputDirs.length; index += 1) {
      const targetOutputDir = workspace.outputDirs[index];
      const relativeOutputDir = workspace.outputRelativeDirs[index];
      if (!targetOutputDir || !relativeOutputDir) continue;
      const scratchOutputDir = path.resolve(scratchWorkspace, relativeOutputDir);
      if (!isInside(scratchRoot, scratchOutputDir)) {
        throw new CodedError(
          'prisma-output-outside-root',
          `Scratch Prisma output escaped staging directory: ${relativeOutputDir}`,
        );
      }

      const nextFiles = await collectOutputFiles(scratchOutputDir);
      if (nextFiles.size === 0) {
        throw new CodedError(
          'prisma-generate-empty-output',
          `prisma generate produced no files in ${relativeOutputDir}`,
        );
      }

      const currentFiles =
        freshness.currentByOutput.get(targetOutputDir) ?? new Map<string, Uint8Array>();
      const plan = planPrismaClientSync(currentFiles, nextFiles);

      for (const relativeFile of plan.write) {
        const bytes = nextFiles.get(relativeFile);
        if (bytes === undefined) continue;
        const destination = path.join(targetOutputDir, relativeFile);
        await writeGeneratedFile(destination, bytes, { durability: 'none' });
      }

      for (const relativeFile of plan.remove) {
        const obsolete = path.join(targetOutputDir, relativeFile);
        await rm(obsolete, { force: true });
        await pruneEmptyDirectories(targetOutputDir, path.dirname(obsolete));
      }

      const outputDigest = computePrismaOutputDigest(nextFiles);
      finalOutputDigest = outputDigest;
      const stamp: PrismaFingerprint = {
        schema: 'devkit-prisma-fingerprint/v1',
        inputDigest,
        outputDigest,
        schemaFiles: [...workspace.schemaFiles],
        generators: generatorVersions,
      };
      await writeGeneratedFile(
        path.join(targetOutputDir, PRISMA_FINGERPRINT_FILENAME),
        `${JSON.stringify(stamp, null, 2)}\n`,
        { durability: 'directory' },
      );
      await openGeneratedDirectory(targetOutputDir);

      totalWritten += plan.write.length;
      totalRemoved += plan.remove.length;
      totalUnchanged += plan.unchanged;
    }

    return DevkitPrismaGenerateOutputSchema.parse({
      ...baseResult,
      mode: 'generate',
      status: 'generated',
      outputDigest: finalOutputDigest,
      written: totalWritten,
      removed: totalRemoved,
      unchanged: totalUnchanged,
    });
  } finally {
    await rm(scratchRoot, { recursive: true, force: true }).catch(
      ignoreMissing(`prisma scratch directory ${scratchRoot}`),
    );
  }
}
