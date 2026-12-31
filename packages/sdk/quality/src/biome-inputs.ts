import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { CheckMemory } from './check-memory.ts';
import { readJsoncFile } from './jsonc.ts';
import { digestOf, type TreeFiles } from './tree-files.ts';

/*
 * What an answer of Biome is made from besides the file it judges: its version, its configuration with
 * everything that configuration takes from installed packages, and the files of the tree it reads as settings.
 */

/** Files Biome reads to judge another one: a package that is installed turns rules on, a compiler option too. */
const SETTINGS =
  /(?:^|\/)(?:package\.json|biome\.jsonc?|\.gitignore|\.ignore|\.editorconfig|[jt]sconfig[^/]*\.json|turbo\.jsonc?)$|\.grit$/;

const RulesSchema = z.record(z.string(), z.unknown());
const LinterSchema = z.object({
  rules: RulesSchema.optional(),
  domains: RulesSchema.optional(),
});
const PluginsSchema = z.array(
  z.union([
    z.string(),
    z.object({ path: z.string() }).transform((plugin) => plugin.path),
  ]),
);
const ConfigSchema = z.object({
  root: z.boolean().optional(),
  linter: LinterSchema.optional(),
  extends: z
    .union([z.string().transform((one) => [one]), z.array(z.string())])
    .optional(),
  plugins: PluginsSchema.optional(),
  vcs: z
    .object({ enabled: z.boolean().optional(), useIgnoreFile: z.boolean().optional() })
    .optional(),
  overrides: z
    .array(
      z.object({ linter: LinterSchema.optional(), plugins: PluginsSchema.optional() }),
    )
    .optional(),
});

/** The names of the rules a part turns on; Biome itself lists only those of the configuration of the root. */
function rulesOf(rules: Record<string, unknown> | undefined): string[] {
  return Object.values(rules ?? {}).flatMap((group) => {
    const read = RulesSchema.safeParse(group);
    return read.success
      ? Object.entries(read.data).flatMap(([rule, level]) =>
          level === 'off' ? [] : [rule],
        )
      : [];
  });
}

export interface BiomeConfiguration {
  /** Every file the configuration is written in, or takes from a package, by what it holds. */
  readonly digest: string;
  /** The rules an override or the configuration of a folder turns on for a part of the files. */
  readonly partRules: readonly string[];
  /** It checks the files Git ignores too. */
  readonly readsIgnored: boolean;
}

/** Where a name in a configuration leads: a file beside it, or one of an installed package. */
function located(from: string, name: string): string | null {
  if (name === '//') return null;
  const beside = path.resolve(path.dirname(from), name);
  if (path.isAbsolute(name) || name.startsWith('.') || existsSync(beside))
    return existsSync(beside) && statSync(beside).isFile() ? beside : null;
  try {
    return Bun.resolveSync(name, path.dirname(from));
  } catch {
    // tolerates: a name nothing answers to; the caller then remembers nothing and Biome says what is wrong.
    return null;
  }
}

/** The configuration of a tree, or `null` when a part of it cannot be read here and nothing may be remembered. */
export function readBiomeConfiguration(
  root: string,
  tree: TreeFiles,
): BiomeConfiguration | null {
  const top = ['biome.json', 'biome.jsonc'].find((name) =>
    existsSync(path.join(root, name)),
  );
  if (top === undefined) return null;
  const read = new Map<string, string>();
  const partRules = new Set<string>();
  let readsIgnored = true;
  const visit = (file: string, ofFolder: boolean): boolean => {
    if (read.has(file)) return true;
    const text = readFileSync(file, 'utf8');
    read.set(file, text);
    if (!/\.jsonc?$/.test(file)) return true;
    const config = ConfigSchema.safeParse(readJsoncFile(file));
    if (!config.success) return false;
    const { data } = config;
    if (file === path.join(root, top))
      readsIgnored = !(data.vcs?.enabled === true && data.vcs.useIgnoreFile === true);
    const parts = data.overrides ?? [];
    for (const { linter } of ofFolder ? [data, ...parts] : parts) {
      /* A domain may turn on any of its rules, and none of them is named. */
      if (linter?.domains !== undefined) return false;
      for (const rule of rulesOf(linter?.rules)) partRules.add(rule);
    }
    const plugins = [data, ...parts].flatMap((part) => part.plugins ?? []);
    return [...(data.extends ?? []), ...plugins].every((name) => {
      const target = located(file, name);
      return target !== null && visit(target, ofFolder);
    });
  };
  if (!visit(path.join(root, top), false)) return null;
  for (const file of tree.files.keys()) {
    if (file === top || !/(?:^|\/)biome\.jsonc?$/.test(file)) continue;
    /* Only a configuration that says it is not a root is read beside the one of the root. */
    const nested = path.join(root, file);
    const config = ConfigSchema.safeParse(readJsoncFile(nested));
    if (config.success && config.data.root === false && !visit(nested, true)) return null;
  }
  return {
    digest: digestOf(
      ...[...read].map(([file, text]) => `${path.relative(root, file)}\0${text}`),
    ),
    partRules: [...partRules],
    readsIgnored,
  };
}

/** The settings among the files of the tree, in one word. */
export function settingsDigest(...trees: readonly TreeFiles[]): string {
  return digestOf(
    ...trees.flatMap((tree) =>
      [...tree.files].flatMap(([file, { content }]) =>
        SETTINGS.test(file) ? [`${file} ${content}`] : [],
      ),
    ),
  );
}

/** What Biome says of itself: its version, and the rules the whole configuration turns on. */
export function readRage(text: string): { version: string; rules: string[] } | null {
  const version = /^\s*Version:\s+(\S+)$/m.exec(text)?.[1];
  const listed = text.split(/^\s*Enabled rules:\s*$/m)[1];
  /* A configuration named from outside is not the one of the tree. */
  if (!/^\s*BIOME_CONFIG_PATH:\s+unset$/m.test(text)) return null;
  if (version === undefined || listed === undefined) return null;
  return {
    version,
    rules: [...listed.matchAll(/^\s+[a-z0-9]+\/(\w+)\s*$/gm)].map(
      (rule) => rule[1] ?? '',
    ),
  };
}

const DomainsSchema = z.record(z.string(), z.array(z.string()));

/** The domains `biome explain <rule>` names. A rule without any says nothing of them. */
function domainsIn(explained: string): string[] | null {
  if (!/^- Diagnostic category: lint\//m.test(explained)) return null;
  const listed = /^Domains\s*$([\s\S]*?)(?=^Description\s*$|(?![\s\S]))/m.exec(
    explained,
  )?.[1];
  return [...(listed ?? '').matchAll(/^- Name: (\w+)\s*$/gm)].map(
    (name) => name[1] ?? '',
  );
}

/** Rules of these domains judge a file by the others: whom it imports, and what type that has. */
const CROSSING = new Set(['project', 'types']);

/**
 * The enabled rules that read other files than the one they judge, by what Biome says of each rule, or `null`
 * when it does not say it of one. Biome is asked once for each of its versions.
 */
export async function crossingRules(
  memory: CheckMemory,
  version: string,
  rules: readonly string[],
  explain: (rule: string) => Promise<string>,
): Promise<string[] | null> {
  const kept = await memory.answer('biome-rules', [version], DomainsSchema);
  const domains = new Map(Object.entries(kept?.value ?? {}));
  const unknown = [...new Set(rules)].filter((rule) => !domains.has(rule));
  for (let at = 0; at < unknown.length; at += 8)
    await Promise.all(
      unknown.slice(at, at + 8).map(async (rule) => {
        const said = domainsIn(await explain(rule));
        if (said !== null) domains.set(rule, said);
      }),
    );
  if (unknown.length > 0)
    await memory.keepAnswer('biome-rules', [version], Object.fromEntries(domains));
  if (rules.some((rule) => !domains.has(rule))) return null;
  return [...new Set(rules)].filter((rule) =>
    domains.get(rule)?.some((domain) => CROSSING.has(domain)),
  );
}
