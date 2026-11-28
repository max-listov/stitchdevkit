import { dirname, resolve } from 'node:path';
import type { z } from 'zod';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { readJsoncFile } from './jsonc.ts';
import type { BiomeProfileSchema } from './passport-rules-schema.ts';

export type BiomeProfile = z.infer<typeof BiomeProfileSchema>;

const PROFILE_PRESETS: Record<BiomeProfile, string> = {
  core: `${DEVKIT_PACKAGE_NAME}/quality/biome-core`,
  strict: `${DEVKIT_PACKAGE_NAME}/quality/biome`,
};

const PROFILE_FILES: Record<BiomeProfile, string> = {
  core: 'biome-core.json',
  strict: 'biome.json',
};

export function biomeProfilePreset(profile: BiomeProfile): string {
  return PROFILE_PRESETS[profile];
}

export function biomeProfileConfig(packageRoot: string, profile: BiomeProfile): string {
  return resolve(packageRoot, 'configs', PROFILE_FILES[profile]);
}

function objectValue(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

function ruleLevel(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const shape = objectValue(value);
  return shape && typeof shape.level === 'string' ? shape.level : null;
}

function configRuleIds(configPath: string, seen: Set<string>): Set<string> {
  const absolute = resolve(configPath);
  if (seen.has(absolute)) return new Set();
  seen.add(absolute);
  const parsed = readJsoncFile(absolute);
  const config = objectValue(parsed);
  if (!config) return new Set();
  const rules = new Set<string>();
  const extended = Array.isArray(config.extends) ? config.extends : [];
  for (const entry of extended) {
    if (typeof entry !== 'string' || !entry.startsWith('.')) continue;
    for (const rule of configRuleIds(resolve(dirname(absolute), entry), seen)) {
      rules.add(rule);
    }
  }
  const linter = objectValue(config.linter);
  const declared = objectValue(linter?.rules);
  if (!declared) return rules;
  if (typeof declared.preset === 'string' && declared.preset !== 'none') {
    rules.add(`preset:${declared.preset}`);
  }
  for (const [group, value] of Object.entries(declared)) {
    if (group === 'preset') continue;
    const members = objectValue(value);
    if (!members) continue;
    for (const [rule, setting] of Object.entries(members)) {
      const level = ruleLevel(setting);
      if (level === 'off') rules.delete(`${group}/${rule}`);
      else if (level !== null) rules.add(`${group}/${rule}`);
    }
  }
  return rules;
}

/** Rule identities owned by a profile, read from the configs that Biome runs. */
export function biomeProfileRules(packageRoot: string, profile: BiomeProfile): string[] {
  return [...configRuleIds(biomeProfileConfig(packageRoot, profile), new Set())].sort();
}

export function biomeProfileDelta(
  packageRoot: string,
  from: BiomeProfile,
  to: BiomeProfile,
): string[] {
  const current = new Set(biomeProfileRules(packageRoot, from));
  return biomeProfileRules(packageRoot, to).filter((rule) => !current.has(rule));
}

/** The next supported adoption step; strict is terminal. */
export function nextBiomeProfile(profile: BiomeProfile): BiomeProfile | null {
  return profile === 'core' ? 'strict' : null;
}
