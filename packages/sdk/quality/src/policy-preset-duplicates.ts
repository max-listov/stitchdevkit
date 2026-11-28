import { applyEdits, modify, parse } from 'jsonc-parser';
import { readJsoncFile } from './jsonc.ts';
import { configurationChain, objectValue, resolvedExtend } from './policy-config.ts';

/** Keys whose value is project-specific by nature, whatever the preset holds at the same place. */
const OWN_KEYS = new Set(['$schema', 'extends', 'plugins', 'overrides']);

type ConfigurationPath = readonly string[];

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** Objects merge key by key and everything else replaces, as Biome merges a configuration it extends. */
function merge(base: unknown, next: unknown): unknown {
  const left = objectValue(base);
  const right = objectValue(next);
  if (left === null || right === null) return next;
  const merged: Record<string, unknown> = { ...left };
  for (const [key, value] of Object.entries(right)) merged[key] = merge(left[key], value);
  return merged;
}

function inheritedConfiguration(input: {
  configPath: string;
  packageRoot: string;
}): Record<string, unknown> {
  const config = objectValue(readJsoncFile(input.configPath)) ?? {};
  let inherited: unknown = {};
  for (const entry of stringList(config.extends)) {
    const extended = resolvedExtend({
      entry,
      configPath: input.configPath,
      packageRoot: input.packageRoot,
    });
    if (extended === null) continue;
    for (const link of configurationChain({
      configPath: extended,
      packageRoot: input.packageRoot,
    })) {
      inherited = merge(inherited, readJsoncFile(link));
    }
  }
  return objectValue(inherited) ?? {};
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The values a project's Biome configuration states that the configurations it extends already
 * state, by path: a repeat changes nothing, hides what the project really sets, and is one more
 * line to move whenever the preset moves.
 */
export function presetDuplicates(input: {
  configPath: string;
  packageRoot: string;
}): ConfigurationPath[] {
  const config = objectValue(readJsoncFile(input.configPath));
  if (config === null) return [];
  const duplicates: ConfigurationPath[] = [];
  const walk = (own: unknown, inherited: unknown, trail: string[]): void => {
    const object = objectValue(own);
    const parent = objectValue(inherited);
    if (object === null || parent === null) return;
    for (const [key, value] of Object.entries(object)) {
      if (trail.length === 0 && OWN_KEYS.has(key)) continue;
      if (!(key in parent)) continue;
      const inheritedValue = parent[key];
      if (objectValue(value) !== null && objectValue(inheritedValue) !== null) {
        walk(value, inheritedValue, [...trail, key]);
      } else if (sameValue(value, inheritedValue)) {
        duplicates.push([...trail, key]);
      }
    }
  };
  walk(config, inheritedConfiguration(input), []);
  return duplicates;
}

/** The configuration text without the given paths; an object left empty by it goes too. */
export function removeConfigurationPaths(
  text: string,
  paths: readonly ConfigurationPath[],
): string {
  const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
  let result = text;
  for (const path of paths) {
    result = applyEdits(result, modify(result, [...path], undefined, options));
  }
  /* Parents the removal emptied: removing the last key of an object leaves `{}` that states nothing. */
  const parents = new Map<string, string[]>();
  for (const path of paths) {
    for (let length = 1; length < path.length; length += 1) {
      parents.set(path.slice(0, length).join('\0'), path.slice(0, length));
    }
  }
  const deepestFirst = [...parents.values()].sort((a, b) => b.length - a.length);
  for (const parent of deepestFirst) {
    const config = objectValue(parse(result));
    let node: unknown = config;
    for (const key of parent) node = objectValue(node)?.[key];
    if (objectValue(node) !== null && Object.keys(objectValue(node) ?? {}).length === 0) {
      result = applyEdits(result, modify(result, [...parent], undefined, options));
    }
  }
  return result;
}
