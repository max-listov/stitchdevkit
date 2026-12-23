import { realpathSync } from 'node:fs';
import { basename, dirname, matchesGlob, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  orNullWhenAbsentSync,
  readdirOrEmptySync,
  readTextOrNullSync,
} from '../../src/fs-presence.ts';
import {
  type BiomeProfile,
  biomeProfileConfig,
  biomeProfilePreset,
  biomeProfileRules,
} from './biome-profile.ts';
import { readJsoncFile, readJsoncState } from './jsonc.ts';
import {
  adoptedRules,
  deferredRules,
  type PolicyDeclaration,
} from './policy-declaration.ts';
import {
  materialisePolicy,
  PARAMETRISED_RULES,
  packagePluginNames,
  packagePluginPath,
  templateNames,
} from './policy-plugins.ts';
import {
  RESTRICTED_IMPORTS_FILE,
  renderRestrictedImports,
} from './policy-restricted-imports.ts';

/**
 * Proof that the policy is switched on in a project.
 *
 * A lint run says nothing about whether this package's rules took part in it.
 * Drop the preset from `extends`, or mistype one plugin path, and Biome lints
 * happily while every rule here stays silent — the gate goes green, the release
 * records "policy satisfied", and the statement is false. That failure is
 * indistinguishable from success by construction, which is the same shape as a
 * rule that silently examines nothing.
 */
type PolicyProblem =
  | { kind: 'unreadable'; configPath: string }
  | { kind: 'missing-preset'; preset: string }
  | { kind: 'wrong-profile'; declared: BiomeProfile; active: BiomeProfile }
  | { kind: 'disabled-core-rule'; rule: string; configPath: string }
  | { kind: 'missing-plugin'; plugin: string }
  | { kind: 'stale-plugin'; plugin: string }
  | { kind: 'deferred-plugin-declared'; plugin: string }
  | { kind: 'plugin-not-from-package'; plugin: string; path: string; expected: string }
  | { kind: 'unexpected-plugin'; plugin: string }
  | { kind: 'missing-restricted-imports'; file: string; directory: string }
  | { kind: 'plugin-excludes-product'; plugin: string; pattern: string }
  | { kind: 'restricted-imports-overridden'; configPath: string; includes: string[] };

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * A plugin as Biome takes it: a path, or `{ path, includes }` that limits the files it runs on.
 * Both forms declare the plugin; the second also says where it does not run.
 */
interface PluginEntry {
  path: string;
  includes: string[] | null;
}

function pluginEntries(value: unknown): PluginEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): PluginEntry[] => {
    if (typeof entry === 'string') return [{ path: entry, includes: null }];
    const object = objectValue(entry);
    const entryPath = object?.path;
    if (typeof entryPath !== 'string') return [];
    return [{ path: entryPath, includes: stringList(object?.includes) }];
  });
}

/*
 * Where a plugin may stop running. A test builds wrong inputs on purpose, so excluding tests from a
 * rule about product code is a scope; excluding anything else is switching the rule off there.
 * An exclusion is a test scope when it matches a path of a test in one of the layouts the family
 * uses and no path of product source; any other exclusion is refused, whatever directory it names.
 */
const TEST_PATHS = [
  'src/a.test.ts',
  'src/a.spec.tsx',
  'src/__tests__/a.ts',
  'test/a.ts',
  'tests/a.ts',
  'packages/app/test/a.ts',
  'packages/app/src/a.test.ts',
];
const PRODUCT_PATHS = [
  'src/index.ts',
  'lib/index.ts',
  'server/index.ts',
  'app/page.tsx',
  'packages/app/src/index.ts',
  'apps/web/src/index.ts',
  'scripts/build.ts',
];

/**
 * The patterns of an `includes` list that take product code out of the plugin: an exclusion that is
 * not a test scope, and the positive patterns themselves when they reach no product path. A
 * positive scope may name a part of a monorepo; one that reaches only tests or nothing runs nowhere.
 */
function productExclusions(includes: readonly string[]): string[] {
  if (includes.length === 0) return ['(no files)'];
  const positive = includes.filter((pattern) => !pattern.startsWith('!'));
  const narrowed = !PRODUCT_PATHS.some((file) =>
    positive.some((pattern) => matchesGlob(file, pattern)),
  )
    ? positive.length > 0
      ? positive
      : ['(no files)']
    : [];
  return [
    ...narrowed,
    ...includes
      .filter((pattern) => pattern.startsWith('!'))
      .filter((pattern) => {
        const excluded = pattern.slice(1);
        return (
          PRODUCT_PATHS.some((file) => matchesGlob(file, excluded)) ||
          !TEST_PATHS.some((file) => matchesGlob(file, excluded))
        );
      }),
  ];
}

export function objectValue(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

export function resolvedExtend(input: {
  entry: string;
  configPath: string;
  packageRoot: string;
}): string | null {
  if (input.entry === biomeProfilePreset('core')) {
    return biomeProfileConfig(input.packageRoot, 'core');
  }
  if (input.entry === biomeProfilePreset('strict')) {
    return biomeProfileConfig(input.packageRoot, 'strict');
  }
  return input.entry.startsWith('.')
    ? resolve(dirname(resolve(input.configPath)), input.entry)
    : null;
}

export function configurationChain(input: {
  configPath: string;
  packageRoot: string;
  seen?: Set<string>;
}): string[] {
  const path = canonicalConfigPath(input.configPath);
  const seen = input.seen ?? new Set<string>();
  if (seen.has(path)) return [];
  seen.add(path);
  const parsed = readJsoncFile(path);
  const config = objectValue(parsed);
  if (!config) return [path];
  const chain: string[] = [];
  for (const entry of stringList(config.extends)) {
    const extended = resolvedExtend({
      entry,
      configPath: path,
      packageRoot: input.packageRoot,
    });
    if (!extended) continue;
    chain.push(
      ...configurationChain({
        configPath: extended,
        packageRoot: input.packageRoot,
        seen,
      }),
    );
  }
  chain.push(path);
  return chain;
}

/** A package preset may be reached through Bun's isolated-linker symlink. Its identity is the file. */
function canonicalConfigPath(file: string): string {
  return orNullWhenAbsentSync(() => realpathSync(file)) ?? resolve(file);
}

function disabledRules(config: Record<string, unknown>): string[] {
  const disabled = new Set<string>();
  const inspect = (candidate: unknown): void => {
    const linter = objectValue(objectValue(candidate)?.linter);
    const rules = objectValue(linter?.rules);
    if (!rules) return;
    for (const [group, value] of Object.entries(rules)) {
      if (group === 'preset') continue;
      const members = objectValue(value);
      if (!members) continue;
      for (const [rule, setting] of Object.entries(members)) {
        const shape = objectValue(setting);
        if (setting === 'off' || shape?.level === 'off') disabled.add(`${group}/${rule}`);
      }
    }
  };
  inspect(config);
  if (Array.isArray(config.overrides)) {
    for (const override of config.overrides) inspect(override);
  }
  return [...disabled];
}

/**
 * The scopes in which a configuration sets `noRestrictedImports` itself: `[]` for its top level,
 * the override's `includes` for an override. Biome replaces the rule's options on the last
 * matching override, so each of these erases the patterns the materialised file carries in the
 * files it covers.
 */
function restrictedImportsScopes(config: Record<string, unknown>): string[][] {
  const sets = (candidate: unknown): boolean =>
    objectValue(objectValue(objectValue(objectValue(candidate)?.linter)?.rules)?.style)
      ?.noRestrictedImports !== undefined;
  const scopes: string[][] = [];
  if (sets(config)) scopes.push([]);
  if (Array.isArray(config.overrides))
    for (const override of config.overrides)
      if (sets(override)) scopes.push(stringList(objectValue(override)?.includes));
  return scopes;
}

/** Where a project keeps its materialised rules when its own list says nothing. */
const MATERIALISED_POLICY_DIRECTORY = '.devkit/plugins';

/**
 * The directory a project keeps its materialised rules in, read from its own configuration: where
 * the restricted-imports file is extended from, else where a rule this package writes is listed. A
 * plugin of any other name is the project's own, and its directory is not one to write or clean.
 */
function materialisedDirectory(config: {
  plugins: readonly string[];
  extended: readonly string[];
}): string {
  const written =
    config.extended.find((entry) => entry.endsWith(RESTRICTED_IMPORTS_FILE)) ??
    config.plugins.find(
      (entry) =>
        PARAMETRISED_RULES.has(basename(entry)) && !entry.includes('/node_modules/'),
    );
  if (written) return dirname(written).replace(/^\.\//, '');
  return MATERIALISED_POLICY_DIRECTORY;
}

/**
 * Where this project materialises the rules its linter runs, read from the
 * configuration that runs them.
 *
 * Asking the Biome configuration rather than assuming the conventional path is
 * what makes the answer the same one the linter uses. A project that
 * materialises elsewhere and a checker that looks in `.devkit/plugins` would
 * agree on nothing: the checker would find no rules, and "no rules on disk"
 * reads exactly like "no rules adopted".
 */
export function materialisedPolicyDirectory(configPath: string): string {
  const config = readJsoncFile(configPath);
  if (typeof config !== 'object' || config === null) {
    return MATERIALISED_POLICY_DIRECTORY;
  }
  return materialisedDirectory({
    plugins: pluginEntries(Reflect.get(config, 'plugins')).map((entry) => entry.path),
    extended: stringList(Reflect.get(config, 'extends')),
  });
}

/**
 * The `extends` and `plugins` a configuration needs to carry this declaration, each null when it
 * carries them already. What the project wrote stays: its order, its other presets and plugins, and
 * the files it limits a rule to.
 */
export function connectedConfiguration(input: {
  configPath: string;
  packageRoot: string;
  declaration: PolicyDeclaration;
}): { extends: unknown[] | null; plugins: unknown[] | null; added: string[] } {
  const { configPath, packageRoot, declaration } = input;
  const config = objectValue(readJsoncFile(configPath)) ?? {};
  const added: string[] = [];
  const ownExtends = stringList(config.extends);
  const preset = biomeProfilePreset(declaration.biomeProfile);
  const other = biomeProfilePreset(
    declaration.biomeProfile === 'strict' ? 'core' : 'strict',
  );
  const problems = inspectPolicyConfiguration(input);
  let extended = [...ownExtends];
  if (
    problems.some(({ kind }) =>
      ['missing-preset', 'wrong-profile', 'unreadable'].includes(kind),
    )
  ) {
    extended = [
      preset,
      ...extended.filter((entry) => entry !== other && entry !== preset),
    ];
    added.push(preset);
  }
  if (!extended.some((entry) => entry.endsWith(RESTRICTED_IMPORTS_FILE))) {
    extended.push(
      `./${materialisedPolicyDirectory(configPath)}/${RESTRICTED_IMPORTS_FILE}`,
    );
    added.push(RESTRICTED_IMPORTS_FILE);
  }

  const directory = materialisedPolicyDirectory(configPath);
  const fromPackage = new Set(packagePluginNames({ declaration, packageRoot }));
  const deferred = new Set(deferredRules(declaration));
  const own: unknown[] = Array.isArray(config.plugins) ? config.plugins : [];
  const missing = new Map(
    adoptedRules(declaration, templateNames(packageRoot)).map((name) => [
      name,
      fromPackage.has(name) ? packagePluginPath(name) : `./${directory}/${name}`,
    ]),
  );
  let moved = false;
  const plugins = own.flatMap((entry): unknown[] => {
    const [read] = pluginEntries([entry]);
    if (read === undefined) return [entry];
    const name = basename(read.path);
    if (deferred.has(name)) {
      moved = true;
      return [];
    }
    const expected = missing.get(name);
    if (expected === undefined) return [entry];
    missing.delete(name);
    if (!fromPackage.has(name) || read.path === expected) return [entry];
    moved = true;
    added.push(name);
    return [
      typeof entry === 'string' ? expected : { ...objectValue(entry), path: expected },
    ];
  });
  plugins.push(...missing.values());
  added.push(...missing.keys());
  return {
    extends: JSON.stringify(extended) === JSON.stringify(ownExtends) ? null : extended,
    plugins: missing.size > 0 || moved ? plugins : null,
    added,
  };
}

export function inspectPolicyConfiguration(input: {
  configPath: string;
  declaration: PolicyDeclaration;
  packageRoot?: string;
}): PolicyProblem[] {
  const packageRoot =
    input.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const config = readJsoncFile(input.configPath);
  if (typeof config !== 'object' || config === null) {
    return [{ kind: 'unreadable', configPath: input.configPath }];
  }

  const problems: PolicyProblem[] = [];
  /*
   * What matters is that the preset is extended, not how it is addressed: a
   * consumer names the package, this workspace names the same file by path.
   */
  const chain = configurationChain({ configPath: input.configPath, packageRoot });
  const coreConfig = canonicalConfigPath(biomeProfileConfig(packageRoot, 'core'));
  const strictConfig = canonicalConfigPath(biomeProfileConfig(packageRoot, 'strict'));
  const active: BiomeProfile | null = chain.includes(strictConfig)
    ? 'strict'
    : chain.includes(coreConfig)
      ? 'core'
      : null;
  if (active === null) {
    problems.push({
      kind: 'missing-preset',
      preset: biomeProfilePreset(input.declaration.biomeProfile),
    });
  } else if (active !== input.declaration.biomeProfile) {
    problems.push({
      kind: 'wrong-profile',
      declared: input.declaration.biomeProfile,
      active,
    });
  }

  const mandatoryCore = new Set(
    biomeProfileRules(packageRoot, 'core').filter((rule) => !rule.startsWith('preset:')),
  );
  const shippedConfigRoot = canonicalConfigPath(resolve(packageRoot, 'configs'));
  for (const path of chain) {
    if (path.startsWith(`${shippedConfigRoot}/`)) continue;
    const read = readJsoncState(path);
    /* A member of the chain that is not there is not extended; one that does not parse hides what it disables. */
    if (read.status === 'absent') continue;
    const local = read.status === 'ok' ? objectValue(read.value) : null;
    if (!local) {
      problems.push({ kind: 'unreadable', configPath: path });
      continue;
    }
    if (basename(path) !== RESTRICTED_IMPORTS_FILE)
      for (const includes of restrictedImportsScopes(local))
        problems.push({
          kind: 'restricted-imports-overridden',
          configPath: path,
          includes,
        });
    for (const rule of disabledRules(local)) {
      if (mandatoryCore.has(rule)) {
        problems.push({ kind: 'disabled-core-rule', rule, configPath: path });
      }
    }
  }

  /*
   * The one rule that is configuration rather than a plugin has to be extended
   * too, and for the same reason: a project that lists the plugins and skips
   * this file bans nothing, while every gate still reports the policy active.
   */
  const restricted = stringList(Reflect.get(config, 'extends')).some((entry) =>
    entry.endsWith(RESTRICTED_IMPORTS_FILE),
  );
  if (!restricted) {
    problems.push({
      kind: 'missing-restricted-imports',
      file: RESTRICTED_IMPORTS_FILE,
      /*
       * Where the plugins were listed from, so the suggested line matches the
       * layout this project actually uses rather than the conventional one.
       */
      directory: materialisedDirectory({
        plugins: pluginEntries(Reflect.get(config, 'plugins')).map((entry) => entry.path),
        extended: stringList(Reflect.get(config, 'extends')),
      }),
    });
  }

  /*
   * A plugin is declared by path, and the path a consumer writes depends on its
   * install layout; the file name is the part that identifies the rule.
   */
  const declaredPaths = new Map<string, string>();
  for (const entry of pluginEntries(Reflect.get(config, 'plugins'))) {
    declaredPaths.set(basename(entry.path), entry.path);
  }
  const declared = new Set(declaredPaths.keys());
  const shipped = templateNames(packageRoot);
  const fromPackage = new Set(
    packagePluginNames({ declaration: input.declaration, packageRoot }),
  );
  for (const plugin of adoptedRules(input.declaration, shipped)) {
    const declaredPath = declaredPaths.get(plugin);
    if (declaredPath === undefined) {
      problems.push({ kind: 'missing-plugin', plugin });
    } else if (fromPackage.has(plugin) && declaredPath !== packagePluginPath(plugin)) {
      problems.push({
        kind: 'plugin-not-from-package',
        plugin,
        path: declaredPath,
        expected: packagePluginPath(plugin),
      });
    }
  }
  for (const entry of pluginEntries(Reflect.get(config, 'plugins'))) {
    if (entry.includes === null) continue;
    for (const pattern of productExclusions(entry.includes))
      problems.push({
        kind: 'plugin-excludes-product',
        plugin: basename(entry.path),
        pattern,
      });
  }
  /* Listing a rule the project declared deferred is the two statements
   * disagreeing; the configuration would run what the declaration denies. */
  for (const plugin of deferredRules(input.declaration)) {
    if (declared.has(plugin)) problems.push({ kind: 'deferred-plugin-declared', plugin });
  }
  return problems;
}

/**
 * The materialised rules must be exactly what this package's templates produce
 * for this declaration. Otherwise the file that runs and the policy that was
 * reviewed are two different things, and a hand-edit is indistinguishable from
 * the real rule.
 */
export function inspectMaterialisedPolicy(input: {
  declaration: PolicyDeclaration;
  pluginDirectory: string;
  packageRoot?: string;
}): PolicyProblem[] {
  const packageRoot =
    input.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const expected = materialisePolicy({ declaration: input.declaration, packageRoot });
  const problems: PolicyProblem[] = [];
  /* The configuration fragment is materialised from the same declaration and is
   * checked the same way: a hand-edit here is a policy nobody reviewed. */
  expected.set(RESTRICTED_IMPORTS_FILE, renderRestrictedImports(input.declaration));
  const written = readdirOrEmptySync(input.pluginDirectory).filter((entry) =>
    entry.endsWith('.grit'),
  );
  /* A rule file the declaration no longer materialises is a copy the linter may still be told to read. */
  for (const entry of written) {
    if (!expected.has(entry)) problems.push({ kind: 'unexpected-plugin', plugin: entry });
  }
  for (const [name, content] of expected) {
    /* A plugin that is not there is stale; one that is there and cannot be read raises instead of passing as stale or fresh. */
    const actual = readTextOrNullSync(resolve(input.pluginDirectory, name));
    if (actual !== content) problems.push({ kind: 'stale-plugin', plugin: name });
  }
  return problems;
}

export function describePolicyProblem(problem: PolicyProblem): string {
  if (problem.kind === 'unreadable') {
    return `${problem.configPath} could not be read as a Biome configuration`;
  }
  if (problem.kind === 'missing-preset') {
    return `extends does not include ${problem.preset}: none of the shared rules are active`;
  }
  if (problem.kind === 'wrong-profile') {
    return `rules.biomeProfile declares ${problem.declared}, but the resolved Biome configuration activates ${problem.active}; extend ${biomeProfilePreset(problem.declared)}`;
  }
  if (problem.kind === 'disabled-core-rule') {
    return `${problem.configPath} disables mandatory core rule ${problem.rule}; core rules cannot be locally switched off`;
  }
  if (problem.kind === 'missing-plugin') {
    return `plugins does not include ${problem.plugin}: that rule never runs`;
  }
  if (problem.kind === 'missing-restricted-imports') {
    /*
     * A refusal that names the problem and not the fix costs the reader a trip
     * into this package's source to learn one line. The path is the one the
     * rules were materialised into, so the sentence is copy-pasteable rather
     * than a hint.
     */
    return `extends does not include ${problem.file}: the raw-dependency ban never runs, and it is the half of this policy a plugin cannot express. Add "./${problem.directory}/${problem.file}" to extends, beside the preset.`;
  }
  if (problem.kind === 'restricted-imports-overridden') {
    return `${problem.configPath} sets noRestrictedImports${problem.includes.length > 0 ? ` for ${problem.includes.join(', ')}` : ''}: Biome replaces the options of the last matching override, so the bans of the materialised file stop applying there. Declare the ban in rules.boundaries.restrictedImports and regenerate the plugins`;
  }
  if (problem.kind === 'plugin-excludes-product') {
    return `${problem.plugin} is limited by includes that leave out more than tests (${problem.pattern}): a plugin may exclude tests, not the code it guards`;
  }
  if (problem.kind === 'plugin-not-from-package') {
    return `${problem.plugin} is listed as ${problem.path}: this rule does not depend on the project and is read from the installed package. List ${problem.expected} and delete the copy`;
  }
  if (problem.kind === 'unexpected-plugin') {
    return `${problem.plugin} is a copy of a rule the package already provides: delete it, or run devkit-quality plugins to remove it`;
  }
  if (problem.kind === 'deferred-plugin-declared') {
    return `${problem.plugin} is declared deferred but listed in the configuration: adopt it in the declaration or remove it from plugins`;
  }
  return `${problem.plugin} does not match what this declaration materialises: regenerate it, and do not hand-edit a materialised rule`;
}
