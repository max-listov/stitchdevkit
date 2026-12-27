import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { NativeCommandError, runNativeCommand } from 'stitchkit/process';
import { z } from 'zod';
import { readJsoncFile } from './jsonc.ts';
import { collectSourceFiles } from './semantic-policy.ts';
import { extendsListOf, resolveTsconfigExtends } from './tsconfig-paths.ts';

/** What the coverage check found: the TypeScript it judged, the configs it asked, and every refusal. */
interface TypeScriptCoverage {
  files: number;
  configs: string[];
  /** The scripts of the project's manifests that run a TypeScript compiler over the types. */
  typeChecks: string[];
  findings: string[];
}

/** A command that reads types: `tsc`, its native port, or the wrapper a component compiler has. */
const TYPE_CHECK_COMMAND =
  /(?:^|[\s/;&|(])(?:tsc|tsgo|vue-tsc|svelte-check)(?=$|[\s;&|)])/u;

/**
 * Which scripts of the project read the types: this check asks the compiler for its list of files and
 * for nothing else, so a type error passes it, and whoever reads the verdict has to know where it does
 * not pass.
 */
function typeCheckScripts(root: string, configs: readonly string[]): string[] {
  const directories = new Set([root, ...configs.map((config) => dirname(config))]);
  return [...directories].flatMap((directory) => {
    const manifest = join(directory, 'package.json');
    if (!existsSync(manifest)) return [];
    const parsed = z
      .object({ scripts: z.record(z.string(), z.string()).default({}) })
      .safeParse(readJsoncFile(manifest));
    if (!parsed.success) return [];
    const place = relative(root, directory);
    return Object.entries(parsed.data.scripts)
      .filter(([, command]) => TYPE_CHECK_COMMAND.test(command))
      .map(([name]) => `bun run ${place === '' ? '' : `--cwd ${place} `}${name}`);
  });
}

const CONFIG_NAME = 'tsconfig.json';
/** A config lists its program in well under a second; two minutes is a hang, not a slow tree. */
const TSC_TIMEOUT_MS = 120_000;
/** One path per line; 64 MiB is a program of hundreds of thousands of files. */
const TSC_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The TypeScript the project installed, which is the compiler its configs were written for. */
function projectCompiler(root: string): string | null {
  const installed = join(root, 'node_modules/.bin/tsc');
  return existsSync(installed) ? installed : null;
}

/**
 * The configs an editor can open for these files: every `tsconfig.json` in a directory between a
 * file and the repository root, and every config one of them references. The language server finds
 * a file's project the same way, walking up from the file, so a file no such config covers is read
 * as a loose script — without its runtime's types, which is the red the editor shows.
 */
function candidateConfigs(root: string, files: readonly string[]): string[] {
  const found = new Set<string>();
  for (const file of files) {
    for (let directory = dirname(file); ; directory = dirname(directory)) {
      const config = join(directory, CONFIG_NAME);
      if (existsSync(config)) found.add(config);
      if (directory === root || directory === dirname(directory)) break;
    }
  }
  const pending = [...found];
  while (pending.length > 0) {
    const config = pending.pop() ?? '';
    for (const referenced of referencesOf(config)) {
      if (found.has(referenced) || !existsSync(referenced)) continue;
      found.add(referenced);
      pending.push(referenced);
    }
  }
  return [...found].sort();
}

/**
 * The configs a solution-style config points at. `tsc -p` on such a config lists nothing of its
 * own (`files: []`), so the projects behind it are asked one by one. A reference names a config
 * file or the directory holding a `tsconfig.json`; a config that cannot be parsed has none here
 * and is refused by `tsc` itself when it is asked.
 */
function referencesOf(config: string): string[] {
  const value = readJsoncFile(config);
  if (value === null || typeof value !== 'object' || !('references' in value)) return [];
  const references = value.references;
  if (!Array.isArray(references)) return [];
  const paths: string[] = [];
  for (const reference of references) {
    if (reference === null || typeof reference !== 'object' || !('path' in reference))
      continue;
    const target = reference.path;
    if (typeof target !== 'string') continue;
    const resolved = resolve(dirname(config), target);
    paths.push(resolved.endsWith('.json') ? resolved : join(resolved, CONFIG_NAME));
  }
  return paths;
}

function canonical(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    // tolerates: a listed file that is gone by now is compared by the path it was listed under
    return file;
  }
}

/**
 * Tri-state effective `contentMappers` resolution across a `tsconfig.json` and its `extends`
 * chain: `true` for a non-empty array, `false` when explicitly cleared or malformed, `undefined`
 * when omitted (so multi-`extends` arrays preserve earlier bases unless a later base overrides).
 */
function effectiveUsesContentMappers(
  config: string,
  visiting: Set<string>,
): boolean | undefined {
  const key = canonical(config);
  if (visiting.has(key)) return undefined;
  visiting.add(key);
  try {
    const parsed = readJsoncFile(config);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    let inherited: boolean | undefined;
    for (const entry of extendsListOf(parsed)) {
      const base = resolveTsconfigExtends(config, entry);
      if (!base) continue;
      const baseResult = effectiveUsesContentMappers(base, visiting);
      if (baseResult !== undefined) inherited = baseResult;
    }
    if (Object.hasOwn(parsed, 'contentMappers')) {
      const own = Reflect.get(parsed, 'contentMappers');
      return Array.isArray(own) && own.length > 0;
    }
    return inherited;
  } finally {
    visiting.delete(key);
  }
}

/** Whether `config` (directly or via `extends`) effectively declares non-empty TS 7 `contentMappers`. */
function usesContentMappers(config: string): boolean {
  return effectiveUsesContentMappers(config, new Set()) === true;
}

type ConfigProgram = { files: string[] } | { refusal: string };

/**
 * The files `tsc -p <config>` would typecheck, as the compiler itself resolves `include`, `exclude`,
 * `files` and imports — a second glob matcher here could be wrong where the compiler is right.
 * A config the compiler refuses credits nothing: on a malformed file it falls back to its defaults
 * and still lists a program, and coverage read from that would be coverage nobody gets.
 */
async function programOf(
  compiler: string,
  config: string,
  root: string,
): Promise<ConfigProgram> {
  const args = usesContentMappers(config)
    ? ['-p', config, '--listFilesOnly', '--runExternalCode']
    : ['-p', config, '--listFilesOnly'];
  const result = await runNativeCommand({
    executable: compiler,
    args,
    cwd: root,
    envPolicy: 'ambient',
    descendants: 'terminate-after-leader',
    timeoutMs: TSC_TIMEOUT_MS,
    capture: true,
    maxOutputBytes: TSC_MAX_OUTPUT_BYTES,
  }).catch((error: unknown) => {
    if (error instanceof NativeCommandError) return error;
    throw error;
  });
  if (result instanceof NativeCommandError)
    return { refusal: `tsc did not complete: ${result.message}` };
  const lines = new TextDecoder()
    .decode(result.stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (result.exitCode !== 0) {
    const diagnostic =
      lines.find((line) => !isAbsolute(line)) ??
      (new TextDecoder().decode(result.stderr).trim() || 'no diagnostic printed');
    return {
      refusal: `tsc refuses this config (exit ${result.exitCode}): ${diagnostic}`,
    };
  }
  return { files: lines.filter((line) => isAbsolute(line)) };
}

/**
 * Whether every TypeScript file under the declared scan roots is in the program of some `tsconfig.json`.
 *
 * A file no config includes still runs — Bun erases its types — so an import of a module that does
 * not exist, or a call the runtime's types would refuse, waits for the line to execute, and the
 * editor shows it red the whole time. The scan roots are what the repository declares as its
 * source; the same roots the semantic scan reads, so the two never disagree about what is source.
 */
export async function inspectTypeScriptCoverage(
  root: string,
  scanRoots: readonly string[],
): Promise<TypeScriptCoverage> {
  const files = await collectSourceFiles(
    scanRoots
      .map((scanRoot) => resolve(root, scanRoot))
      .filter((path) => existsSync(path)),
  );
  if (files.length === 0) return { files: 0, configs: [], typeChecks: [], findings: [] };
  const compiler = projectCompiler(root);
  if (compiler === null)
    return {
      files: files.length,
      configs: [],
      typeChecks: [],
      findings: [
        `TypeScript is not installed in this project (node_modules/.bin/tsc): ${files.length} TypeScript file(s) under ${scanRoots.join(', ')} cannot be typechecked; install typescript`,
      ],
    };
  const configs = candidateConfigs(root, files);
  const findings: string[] = [];
  const covered = new Set<string>();
  for (const config of configs) {
    const program = await programOf(compiler, config, root);
    if ('refusal' in program) {
      findings.push(`${relative(root, config)}: ${program.refusal}`);
      continue;
    }
    for (const file of program.files) covered.add(canonical(file));
  }
  for (const file of files.sort()) {
    if (covered.has(canonical(file))) continue;
    findings.push(
      `${relative(root, file)}: no tsconfig.json typechecks this file; include it in the nearest one, with the types of the runtime it runs on (Bun: "types": ["bun"])`,
    );
  }
  return {
    files: files.length,
    configs: configs.map((config) => relative(root, config)),
    typeChecks: typeCheckScripts(root, configs),
    findings,
  };
}
