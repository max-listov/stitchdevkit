import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readJsoncFile } from './jsonc.ts';

/**
 * TypeScript path aliases, resolved the way TypeScript resolves them.
 *
 * A bare specifier is not automatically a package: `@/config` and `@board/_hooks`
 * are internal files declared by `compilerOptions.paths`. The dependency guard
 * asks this module first, because ignoring every specifier that starts with `@`
 * would blind it to real scoped packages, which is the class it exists to catch.
 */
type AliasClassification =
  /* The alias is declared and its target exists: an internal file. */
  | 'resolved'
  /* Declared by a pattern, but nothing is on disk: the typecheck gate's report. */
  | 'declared-unresolved'
  /* No alias applies; classify it as a package import. */
  | 'not-alias';

const CONFIG_NAMES = ['tsconfig.json', 'jsconfig.json'];

/*
 * Extensions TypeScript and bundlers append to an extensionless specifier,
 * plus the asset kinds an alias commonly points at. Only used to prove a target
 * exists, never to decide which file wins.
 */
const EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.d.ts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.scss',
  '.svg',
];

interface EffectiveConfig {
  /** Absolute `baseUrl` directory, or null when the config declares none. */
  baseUrl: string | null;
  patterns: Array<{ pattern: string; targets: string[] }>;
  /** Absolute directory the `paths` targets are resolved against. */
  patternBase: string | null;
}

const EMPTY: EffectiveConfig = { baseUrl: null, patterns: [], patternBase: null };

function optionsOf(parsed: unknown): Record<string, unknown> | null {
  if (typeof parsed !== 'object' || parsed === null) return null;
  const options = Reflect.get(parsed, 'compilerOptions');
  if (typeof options !== 'object' || options === null) return null;
  return Object(options);
}

/** Regular file check that rejects directories and treats `ENOTDIR` on file-as-parent probes as absent. */
function isExistingFile(candidate: string): boolean {
  try {
    return statSync(candidate, { throwIfNoEntry: false })?.isFile() === true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOTDIR') {
      return false;
    }
    throw error;
  }
}

function firstExistingFile(candidates: string[]): string | null {
  for (const candidate of candidates) if (isExistingFile(candidate)) return candidate;
  return null;
}

/**
 * `extends` accepts a relative path, a path without its `.json`, a directory,
 * or a package name resolved through `node_modules` (including `package.json` `exports`).
 * An unresolvable base is skipped: a broken `extends` is the typecheck's error.
 */
export function resolveTsconfigExtends(configPath: string, value: string): string | null {
  if (value === '') return null;
  const from = dirname(configPath);
  if (value.startsWith('.') || isAbsolute(value)) {
    const target = resolve(from, value);
    return firstExistingFile([target, `${target}.json`, join(target, 'tsconfig.json')]);
  }
  let directory = from;
  while (true) {
    const target = join(directory, 'node_modules', value);
    const found = firstExistingFile([
      target,
      `${target}.json`,
      join(target, 'tsconfig.json'),
    ]);
    if (found) return found;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  const requireFromConfig = createRequire(resolve(configPath));
  for (const candidate of [value, `${value}.json`, `${value}/tsconfig.json`]) {
    let resolved: string;
    try {
      resolved = requireFromConfig.resolve(candidate);
    } catch {
      // tolerates: an unresolvable or non-exported package extends entry is left for tsc to report
      continue;
    }
    if (isAbsolute(resolved) && /\.jsonc?$/i.test(resolved) && isExistingFile(resolved)) {
      return resolved;
    }
  }
  return null;
}

/** Normalized `extends` entries declared by a parsed `tsconfig.json`. */
export function extendsListOf(parsed: unknown): string[] {
  if (typeof parsed !== 'object' || parsed === null) return [];
  const value = Reflect.get(parsed, 'extends');
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string');
  return [];
}

function patternsOf(options: Record<string, unknown>): Array<{
  pattern: string;
  targets: string[];
}> | null {
  const paths = options.paths;
  if (typeof paths !== 'object' || paths === null) return null;
  const patterns: Array<{ pattern: string; targets: string[] }> = [];
  for (const [pattern, value] of Object.entries(Object(paths))) {
    if (!Array.isArray(value)) continue;
    const targets = value.filter((entry): entry is string => typeof entry === 'string');
    if (targets.length > 0) patterns.push({ pattern, targets });
  }
  return patterns;
}

/**
 * The config a file answers to, with `extends` applied. A later `extends` entry
 * and the config's own options both win over what they inherit, and inherited
 * `paths` keep the base of the config that declared them — TypeScript resolves
 * an inherited mapping relative to its own origin, not to the child.
 */
function readEffectiveConfig(
  configPath: string,
  cache: Map<string, EffectiveConfig>,
  visiting: Set<string>,
): EffectiveConfig {
  const cached = cache.get(configPath);
  if (cached) return cached;
  if (visiting.has(configPath)) return EMPTY; /* Cyclic `extends`: stop. */
  visiting.add(configPath);

  let effective: EffectiveConfig = EMPTY;
  const parsed = readJsoncFile(configPath);
  for (const entry of extendsListOf(parsed)) {
    const base = resolveTsconfigExtends(configPath, entry);
    if (!base) continue;
    const inherited = readEffectiveConfig(base, cache, visiting);
    effective = {
      baseUrl: inherited.baseUrl ?? effective.baseUrl,
      patterns: inherited.patterns.length > 0 ? inherited.patterns : effective.patterns,
      patternBase:
        inherited.patterns.length > 0 ? inherited.patternBase : effective.patternBase,
    };
  }

  const options = optionsOf(parsed);
  if (options) {
    const ownBaseUrl =
      typeof options.baseUrl === 'string'
        ? resolve(dirname(configPath), options.baseUrl)
        : null;
    const baseUrl = ownBaseUrl ?? effective.baseUrl;
    const ownPatterns = patternsOf(options);
    effective = {
      baseUrl,
      patterns: ownPatterns ?? effective.patterns,
      /* `paths` sit on `baseUrl` when there is one, else on their own config. */
      patternBase: ownPatterns ? (baseUrl ?? dirname(configPath)) : effective.patternBase,
    };
  }

  visiting.delete(configPath);
  cache.set(configPath, effective);
  return effective;
}

/**
 * TypeScript picks the longest matching prefix, and an exact pattern beats any
 * wildcard. A pattern carries at most one `*`. Node reads the `imports` of a
 * `package.json` by the same rule.
 */
export function matchPattern(
  patterns: Array<{ pattern: string; targets: string[] }>,
  specifier: string,
): { targets: string[]; capture: string; wildcard: boolean } | null {
  let best: {
    targets: string[];
    capture: string;
    wildcard: boolean;
    weight: number;
  } | null = null;
  for (const { pattern, targets } of patterns) {
    const star = pattern.indexOf('*');
    if (star === -1) {
      if (pattern === specifier) return { targets, capture: '', wildcard: false };
      continue;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (specifier.length < prefix.length + suffix.length) continue;
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    const capture = specifier.slice(prefix.length, specifier.length - suffix.length);
    if (best === null || prefix.length > best.weight) {
      best = { targets, capture, wildcard: true, weight: prefix.length };
    }
  }
  return best
    ? { targets: best.targets, capture: best.capture, wildcard: best.wildcard }
    : null;
}

function targetExists(candidate: string, cache: Map<string, boolean>): boolean {
  const known = cache.get(candidate);
  if (known !== undefined) return known;
  let exists = false;
  for (const extension of EXTENSIONS) {
    if (existsSync(`${candidate}${extension}`)) {
      exists = true;
      break;
    }
  }
  if (!exists) {
    for (const extension of EXTENSIONS) {
      if (extension === '') continue;
      if (existsSync(join(candidate, `index${extension}`))) {
        exists = true;
        break;
      }
    }
  }
  cache.set(candidate, exists);
  return exists;
}

interface TsconfigAliases {
  classify(file: string, specifier: string): AliasClassification;
}

export function createTsconfigAliases(): TsconfigAliases {
  const configs = new Map<string, EffectiveConfig>();
  const nearest = new Map<string, EffectiveConfig>();
  const existence = new Map<string, boolean>();

  function configFor(file: string): EffectiveConfig {
    let directory = dirname(resolve(file));
    const visited: string[] = [];
    while (true) {
      const known = nearest.get(directory);
      if (known) {
        for (const entry of visited) nearest.set(entry, known);
        return known;
      }
      visited.push(directory);
      const configPath = firstExistingFile(
        CONFIG_NAMES.map((name) => join(directory, name)),
      );
      if (configPath) {
        const effective = readEffectiveConfig(configPath, configs, new Set());
        for (const entry of visited) nearest.set(entry, effective);
        return effective;
      }
      const parent = dirname(directory);
      if (parent === directory) {
        for (const entry of visited) nearest.set(entry, EMPTY);
        return EMPTY;
      }
      directory = parent;
    }
  }

  return {
    classify(file, specifier) {
      const config = configFor(file);
      if (config.patternBase !== null) {
        const match = matchPattern(config.patterns, specifier);
        if (match) {
          for (const target of match.targets) {
            const candidate = resolve(
              config.patternBase,
              target.replace('*', match.capture),
            );
            if (targetExists(candidate, existence)) return 'resolved';
          }
          /*
           * A catch-all `"*"` matches every package name too, so it must not
           * silence the guard when nothing is on disk; a specific alias that
           * resolves to nothing is a typecheck failure, reported there.
           */
          if (!(match.wildcard && match.capture === specifier)) {
            return 'declared-unresolved';
          }
        }
      }
      if (config.baseUrl !== null) {
        if (targetExists(resolve(config.baseUrl, specifier), existence))
          return 'resolved';
      }
      return 'not-alias';
    },
  };
}
