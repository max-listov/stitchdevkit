import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import {
  ambientEnvironmentWith,
  type CommandOutcome,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { nodeTargetRoot } from '../../../src/node-target-root.ts';
import {
  DevStandRefusalCodeSchema,
  DevStandRunnerRefusal,
  isForbiddenShellExecutable,
} from './contract.ts';
import { scanPathForExecutables } from './executable.ts';
import { readDevStandHostDefaults } from './host-defaults.ts';

const DECLARATION_LOAD_TIMEOUT_MS = 30_000;
const DECLARATION_OUTPUT_MAX_BYTES = 2 * 1024 * 1024;
const SUBPROCESS_STREAM_MAX_BYTES = 256 * 1024;
const STANDARD_SHARED_BIN_DIRS: readonly string[] = [
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
];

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

const SubprocessDeclarationResultSchema = z.discriminatedUnion('ok', [
  SubprocessDeclarationSuccessSchema,
  SubprocessDeclarationFailureSchema,
]);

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
  '  const declaration = hasDefault ? loaded.default : hasNamed ? loaded.devStand : null;',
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
].join('\n');

const BUN_BINARY_NAME_PATTERN = /^bun(?:\.exe|-[0-9A-Za-z._-]+)?$/i;

function isBunBinaryName(filePath: string): boolean {
  return BUN_BINARY_NAME_PATTERN.test(path.basename(filePath));
}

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
    if (!isBunBinaryName(candidate) && !isBunBinaryName(resolved)) return false;
    if (selfRealPath !== null && resolved === selfRealPath) return false;
    return true;
  } catch {
    // tolerates: absent, unreadable, or broken bun candidate yields to the next ranked path.
    return false;
  }
}

/**
 * Find a working physical `bun` runtime on the host for evaluating an external repository's
 * `devkit.dev.ts` when `devkit-dev` runs from a compiled standalone binary (`/$bunfs/`).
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

  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | null | undefined) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };

  push(input.bunPath);
  push(hostDefaults?.bunPath);
  for (const dir of hostDefaults?.preferredBinDirs ?? []) {
    push(path.posix.join(dir, 'bun'));
  }
  for (const dir of STANDARD_SHARED_BIN_DIRS) {
    push(path.posix.join(dir, 'bun'));
  }
  const pathEnv = input.pathEnv ?? Bun.env.PATH;
  const fromPath =
    input.whichAll !== undefined
      ? input.whichAll('bun')
      : scanPathForExecutables('bun', pathEnv);
  for (const found of fromPath) push(found);
  push((input.which ?? ((name: string) => Bun.which(name)))('bun'));
  if (!selfIsCompiled) {
    const base = path.basename(process.execPath).toLowerCase();
    if (base === 'bun' || base === 'bun.exe') push(process.execPath);
  }

  for (const candidate of candidates) {
    if (await isUsableBunExecutable(candidate, selfRealPath)) return candidate;
  }

  throw new DevStandRunnerRefusal(
    'dev-stand-executable-unsafe',
    'cannot find a bun executable to load devkit.dev.ts from the global host command; install bun on PATH, pass --bun-path, or configure bunPath in dev-stand-defaults.json',
  );
}

/**
 * Evaluate a repository's `devkit.dev.ts` inside an external `bun --no-env-file` subprocess so
 * bare package imports resolve from the repository's own `node_modules` instead of `/$bunfs/`.
 */
export async function loadDevStandModuleViaBunSubprocess(input: {
  projectRoot: string;
  configFile: string;
  bunExecutable: string;
  timeoutMs?: number;
}): Promise<{ found: boolean; candidate: unknown }> {
  const timeoutMs = input.timeoutMs ?? DECLARATION_LOAD_TIMEOUT_MS;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'devkit-dev-load-'));
  const outputFile = path.join(tempDir, 'declaration.json');

  try {
    let outcome: CommandOutcome;
    try {
      outcome = await runFiniteCommand({
        argv: [input.bunExecutable, '--no-env-file', '-e', DECLARATION_LOADER_SCRIPT],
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

    if (!parsed.data.ok) {
      if (parsed.data.refusalCode !== null) {
        const refusalCode = DevStandRefusalCodeSchema.safeParse(parsed.data.refusalCode);
        if (refusalCode.success) {
          throw new DevStandRunnerRefusal(refusalCode.data, parsed.data.message, {
            preserveMessage: true,
          });
        }
      }
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `failed to load ${input.configFile}: ${parsed.data.message}`,
      );
    }

    return {
      found: parsed.data.found,
      candidate: parsed.data.found ? parsed.data.declaration : undefined,
    };
  } finally {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      // tolerates: best-effort cleanup of the declaration loader scratch directory.
    }
  }
}
