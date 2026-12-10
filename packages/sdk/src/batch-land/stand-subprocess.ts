import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularBytes } from '../bounded-file.ts';
import {
  ambientEnvironmentWithoutInspector,
  type CommandOutcome,
  commandText,
  currentProcessEnvironment,
  runFiniteCommand,
} from '../command.ts';
import { overranCommandBound } from '../command-error.ts';
import { isMissing, statOrNull } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { withRunScratch } from '../run-scratch.ts';
import type { BatchLandRefusal } from './contract.ts';

const STAND_LOAD_TIMEOUT_MS = 15_000;
const STAND_OUTPUT_MAX_BYTES = 2 * 1024 * 1024;
const SUBPROCESS_STREAM_MAX_BYTES = 256 * 1024;
const STANDARD_BIN_DIRS: readonly string[] = ['/usr/local/bin', '/usr/bin', '/bin'];

const SubprocessStandSuccessSchema = z.strictObject({
  ok: z.literal(true),
  stack: z.unknown(),
});

const SubprocessStandFailureSchema = z.strictObject({
  ok: z.literal(false),
  message: z.string(),
});

const SubprocessStandResultSchema = z.discriminatedUnion('ok', [
  SubprocessStandSuccessSchema,
  SubprocessStandFailureSchema,
]);

/**
 * Bounded evaluator script run inside an isolated `bun --no-env-file` child process.
 *
 * Imports the consumer's desktop-dev stack declaration once, resolves either the explicitly named
 * export or a standard default/factory export, extracts only the serializable stack fields needed
 * for restart warnings (preserving boolean presence of Vite and runtime hooks), and writes JSON
 * to a scratch file so module stdout noise never corrupts `devkit-land --json`.
 */
const STAND_LOADER_SCRIPT = [
  "import { writeFileSync } from 'node:fs';",
  "import { pathToFileURL } from 'node:url';",
  'const modulePath = process.env.DEVKIT_BATCH_LAND_STAND_MODULE;',
  'const outputFile = process.env.DEVKIT_BATCH_LAND_STAND_OUTPUT;',
  "const exportName = process.env.DEVKIT_BATCH_LAND_STAND_EXPORT || '';",
  'delete process.env.DEVKIT_BATCH_LAND_STAND_MODULE;',
  'delete process.env.DEVKIT_BATCH_LAND_STAND_OUTPUT;',
  'delete process.env.DEVKIT_BATCH_LAND_STAND_EXPORT;',
  "if (!modulePath || !outputFile) throw new Error('missing stand loader paths');",
  'const DEFAULT_EXPORTS = [',
  "  'default',",
  "  'desktopDevStack',",
  "  'devStack',",
  "  'stack',",
  "  'createDesktopDevStack',",
  "  'createDevStack',",
  "  'createStack',",
  '];',
  'const isDesktopStackLike = (value) =>',
  "  Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&",
  "  typeof value.repositoryRoot === 'string' &&",
  "  typeof value.productName === 'string' &&",
  "  typeof value.manager === 'object' && value.manager !== null;",
  'const fail = (message) => {',
  '  writeFileSync(outputFile, JSON.stringify({ ok: false, message }), "utf8");',
  '  process.exit(1);',
  '};',
  'try {',
  '  const mod = await import(pathToFileURL(modulePath).href);',
  '  let candidate;',
  '  let resolvedExport = null;',
  '  if (exportName) {',
  '    if (!(exportName in mod) || mod[exportName] === undefined) {',
  '      fail("export \\"" + exportName + "\\" was not found in " + modulePath);',
  '    }',
  '    candidate = mod[exportName];',
  '    resolvedExport = exportName;',
  '  } else {',
  '    for (const key of DEFAULT_EXPORTS) {',
  '      if (key in mod && mod[key] !== undefined) {',
  '        candidate = mod[key];',
  '        resolvedExport = key;',
  '        break;',
  '      }',
  '    }',
  '    if (resolvedExport === null) {',
  '      const matches = Object.entries(mod).filter(([, value]) => isDesktopStackLike(value));',
  '      if (matches.length === 1) {',
  '        resolvedExport = matches[0][0];',
  '        candidate = matches[0][1];',
  '      }',
  '    }',
  '  }',
  '  if (resolvedExport === null) {',
  '    fail("no desktop-dev stack export found in " + modulePath + " (expected default, desktopDevStack, devStack, stack, createDesktopDevStack, createDevStack, createStack, or an explicit \\"export\\" field)");',
  '  }',
  "  if (typeof candidate === 'function') {",
  '    candidate = await candidate();',
  '  }',
  "  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {",
  '    fail("export \\"" + resolvedExport + "\\" in " + modulePath + " did not evaluate to a desktop-dev stack object");',
  '  }',
  '  const manager =',
  "    candidate.manager && typeof candidate.manager === 'object' && !Array.isArray(candidate.manager)",
  '      ? {',
  '          kind: candidate.manager.kind,',
  "          ...(typeof candidate.manager.name === 'string' ? { name: candidate.manager.name } : {}),",
  "          ...(typeof candidate.manager.label === 'string' ? { label: candidate.manager.label } : {}),",
  '        }',
  '      : candidate.manager;',
  '  const stack = {',
  '    repositoryRoot: candidate.repositoryRoot,',
  '    productName: candidate.productName,',
  '    manager,',
  '    lockfiles: candidate.lockfiles === undefined ? [] : candidate.lockfiles,',
  '    cargoLockFiles: candidate.cargoLockFiles === undefined ? [] : candidate.cargoLockFiles,',
  '    hasVite: Array.isArray(candidate.viteCommand) && candidate.viteCommand.length > 0,',
  '    hasRuntime:',
  "      typeof candidate.runtimeProcessMatcher === 'function' ||",
  "      typeof candidate.inspectRuntime === 'function' ||",
  '      (Array.isArray(candidate.extraBinaries) && candidate.extraBinaries.length > 0),',
  '  };',
  '  writeFileSync(outputFile, JSON.stringify({ ok: true, stack }), "utf8");',
  '} catch (error) {',
  '  const message = error instanceof Error ? error.message : String(error);',
  '  fail(message);',
  '}',
  'process.exit(0);',
].join('\n');

async function isExecutableBunFile(
  candidate: string,
  selfRealPath: string | null,
): Promise<boolean> {
  if (!path.isAbsolute(candidate)) return false;
  try {
    const info = await statOrNull(candidate);
    if (info === null || !info.isFile() || (info.mode & 0o111) === 0) return false;
    const resolved = await realpath(candidate);
    if (selfRealPath !== null && resolved === selfRealPath) return false;
    return true;
  } catch {
    // tolerates: unreadable or dangling PATH candidate yields to the next bun executable candidate.
    return false;
  }
}

/** Locate a usable physical `bun` executable for evaluating a consumer's TypeScript stand module. */
export async function resolveStandBunExecutable(): Promise<string | null> {
  const selfIsCompiled = import.meta.url.includes('$bunfs');
  const runningBun =
    !selfIsCompiled && typeof Reflect.get(process.versions, 'bun') === 'string';
  if (runningBun && (await isExecutableBunFile(process.execPath, null))) {
    return process.execPath;
  }

  let selfRealPath: string | null = null;
  if (selfIsCompiled) {
    try {
      selfRealPath = await realpath(process.execPath);
    } catch {
      // tolerates: unresolvable compiled execPath falls back to raw process.execPath self-guard.
      selfRealPath = process.execPath;
    }
  }

  const binName = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const envPath = currentProcessEnvironment().PATH ?? '';
  const directories = [
    ...envPath.split(path.delimiter).filter((dir) => dir.length > 0),
    ...STANDARD_BIN_DIRS,
  ];
  const seen = new Set<string>();
  for (const dir of directories) {
    const candidate = path.join(dir, binName);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await isExecutableBunFile(candidate, selfRealPath)) return candidate;
  }
  return null;
}

/** Evaluate one stand module inside a bounded `bun --no-env-file` child process and return its raw stack payload. */
export async function evaluateStandModuleSubprocess(input: {
  readonly realCheckout: string;
  readonly relativeModulePath: string;
  readonly absoluteModulePath: string;
  readonly exportName?: string;
  readonly bunExecutable: string;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly rawStack: unknown }
  | { readonly ok: false; readonly refusal: BatchLandRefusal }
> {
  return await withRunScratch(
    {
      prefix: 'batch-land-stand',
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    },
    async (scratch) => {
      const outputFile = path.join(scratch.root, 'stand.json');
      let outcome: CommandOutcome;
      try {
        outcome = await runFiniteCommand({
          argv: [input.bunExecutable, '--no-env-file', '-e', STAND_LOADER_SCRIPT],
          cwd: input.realCheckout,
          environment: ambientEnvironmentWithoutInspector({
            DEVKIT_BATCH_LAND_STAND_MODULE: input.absoluteModulePath,
            DEVKIT_BATCH_LAND_STAND_OUTPUT: outputFile,
            ...(input.exportName === undefined
              ? {}
              : { DEVKIT_BATCH_LAND_STAND_EXPORT: input.exportName }),
          }),
          timeoutMs: STAND_LOAD_TIMEOUT_MS,
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: SUBPROCESS_STREAM_MAX_BYTES } },
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      } catch (error) {
        if (input.signal?.aborted) throw error;
        const detail = overranCommandBound(error, 'timeout')
          ? `stand module "${input.relativeModulePath}" timed out after ${STAND_LOAD_TIMEOUT_MS} ms`
          : `failed to evaluate stand module "${input.relativeModulePath}": ${error instanceof Error ? error.message : String(error)}`;
        return {
          ok: false,
          refusal: {
            code: 'stand-declaration-invalid',
            path: input.relativeModulePath,
            detail,
          },
        };
      }

      let rawBytes: Buffer | null = null;
      try {
        rawBytes = await readBoundedRegularBytes(outputFile, STAND_OUTPUT_MAX_BYTES, {
          singleLink: true,
        });
      } catch (error) {
        if (!isMissing(error)) {
          return {
            ok: false,
            refusal: {
              code: 'stand-declaration-invalid',
              path: input.relativeModulePath,
              detail: `failed to read evaluated stand output for "${input.relativeModulePath}": ${error instanceof Error ? error.message : String(error)}`,
            },
          };
        }
      }

      if (rawBytes === null) {
        const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
        const stdout = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
        const detail =
          stderr ||
          stdout ||
          `bun exited with status ${outcome.exitCode ?? outcome.signal ?? 'unknown'}`;
        return {
          ok: false,
          refusal: {
            code: 'stand-declaration-invalid',
            path: input.relativeModulePath,
            detail: `failed to load stand module "${input.relativeModulePath}": ${detail}`,
          },
        };
      }

      let decodedText: string;
      try {
        decodedText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
      } catch (error) {
        return {
          ok: false,
          refusal: {
            code: 'stand-declaration-invalid',
            path: input.relativeModulePath,
            detail: `failed to decode stand output for "${input.relativeModulePath}": ${error instanceof Error ? error.message : String(error)}`,
          },
        };
      }

      const envelope = SubprocessStandResultSchema.safeParse(
        parseJsonOrNull(decodedText),
      );
      if (!envelope.success) {
        return {
          ok: false,
          refusal: {
            code: 'stand-declaration-invalid',
            path: input.relativeModulePath,
            detail: `unexpected stand loader payload for "${input.relativeModulePath}"`,
          },
        };
      }
      if (!envelope.data.ok) {
        return {
          ok: false,
          refusal: {
            code: 'stand-declaration-invalid',
            path: input.relativeModulePath,
            detail: `failed to evaluate stand module "${input.relativeModulePath}": ${envelope.data.message}`,
          },
        };
      }
      return { ok: true, rawStack: envelope.data.stack };
    },
  );
}
