import type { PolicyDeclaration } from './policy-declaration.ts';

/**
 * The one rule this package could not write as a plugin, and why it stopped
 * trying.
 *
 * Banning a raw dependency means recognising a module specifier, and a module
 * specifier arrives in fifteen syntactic shapes. A GritQL snippet matches an
 * exact shape, so the rule enumerated all fifteen — and a snippet also matches
 * an exact *arity*: measured, `export { $a, $b } from $source` matches a
 * re-export of exactly two names and nothing else. There is no list
 * metavariable that helps; `$$$` and `$...` compile without complaint and match
 * nothing at all, which is the worst way for a rule to be wrong.
 *
 * So `export { Server as McpServer, Types } from '@modelcontextprotocol/sdk'`
 * walked straight through a rule whose entire purpose was to stop it, and no
 * enumeration could ever close that: the next specifier is always one more than
 * the last shape anybody wrote down.
 *
 * Biome's own `noRestrictedImports` recognises the specifier rather than the
 * syntax, so every shape and every arity is covered by construction. What it
 * cannot do alone is exempt a directory *per package* — and that is exactly
 * what the declaration says, since the four packages answer to three different
 * boundaries. An override can redefine the rule's options for a path, so each
 * boundary gets an override carrying the patterns it does *not* exempt.
 * Measured on the shape the plugin missed: inside the adapter boundary the SDK
 * re-export is silent and the client re-export still fires.
 *
 * `require()` stays with the plugin. Biome's rule does not recognise it, and a
 * rule that silently stops at one form is the defect this file exists to end.
 */
interface RestrictedPackage {
  /** The package name, and the prefix of every subpath under it. */
  name: string;
  /** Which declared boundary is allowed to depend on it raw. */
  boundary: 'mcpAdapter' | 'mcpClientAdapter' | 'mcpAppsAdapter';
  message: string;
}

const RESTRICTED_PACKAGES: readonly RestrictedPackage[] = [
  {
    name: '@modelcontextprotocol/sdk',
    boundary: 'mcpAdapter',
    message:
      "Use StitchKit's public tool exports; a raw MCP SDK dependency belongs only in the adapter boundary this project declares.",
  },
  {
    name: '@modelcontextprotocol/server',
    boundary: 'mcpAdapter',
    message:
      'Use stitchkit/tools/mcp; a raw MCP server dependency belongs only in the declared server adapter boundary.',
  },
  {
    name: '@modelcontextprotocol/client',
    boundary: 'mcpClientAdapter',
    message:
      "Use StitchKit's public client surface; a raw MCP client dependency belongs only in the declared client/test adapter boundary.",
  },
  {
    name: '@modelcontextprotocol/ext-apps',
    boundary: 'mcpAppsAdapter',
    message:
      'A raw MCP Apps dependency belongs only in the explicitly declared browser/widget adapter boundary.',
  },
];

interface RestrictedPattern {
  group: string[];
  message: string;
}

function pattern(restricted: RestrictedPackage): RestrictedPattern {
  return {
    group: [restricted.name, `${restricted.name}/**`],
    message: restricted.message,
  };
}

interface RestrictedRule {
  linter: {
    rules: {
      style: {
        noRestrictedImports: {
          level: 'error';
          options: { patterns: RestrictedPattern[] };
        };
      };
    };
  };
}

function rule(patterns: RestrictedPattern[]): RestrictedRule {
  return {
    linter: {
      rules: {
        style: {
          noRestrictedImports: { level: 'error', options: { patterns } },
        },
      },
    },
  };
}

/**
 * What a declared boundary value covers: that path, and everything beneath it.
 *
 * Emitting only the "under it" half — a globstar, the value, and a trailing globstar — would read
 * every value as a directory and nothing else: a value naming a file would ask for the entries
 * *inside* a file, a glob that cannot match anything, and nothing would refuse it at any step
 * (materialisation succeeds, the policy verifies as active, and the rule keeps banning the
 * import in the exact file the exemption was written for).
 *
 * Both forms are emitted rather than one chosen, because which of the two a
 * value is cannot be told from the string: a directory may carry a dot and a
 * file may not, so sniffing the extension would be this package guessing about
 * someone else's layout again. "This path and everything under it" is true of a
 * file and of a directory alike, and needs no guess.
 */
function boundaryIncludes(value: string): string[] {
  return [`**/${value}`, `**/${value}/**`];
}

/**
 * Whether one declared value's pattern also covers another's.
 *
 * The pattern for `src` matches every file the pattern for `src/mcp` matches,
 * so two declared paths in that relation produce two overrides that both apply
 * — and Biome replaces rule options on the later match rather than merging
 * them. Segment containment is the exact relation the patterns have, because
 * both are open at each end.
 */
function covers(outer: string, inner: string): boolean {
  if (outer === inner) return false;
  const outerParts = outer.split('/').filter(Boolean);
  const innerParts = inner.split('/').filter(Boolean);
  if (outerParts.length >= innerParts.length) return false;
  return innerParts.some((_, index) =>
    outerParts.every((part, offset) => innerParts[index + offset] === part),
  );
}

/** A banned import and the directories that may still import it. */
interface Ban {
  pattern: RestrictedPattern;
  exemptPaths: readonly string[];
}

/**
 * The raw packages this package bans, each exempt where the declared boundary says, followed by
 * the repository's own bans with the exemptions they name. Both kinds compose the same way: a
 * second ban is one more pattern in each override, never a second override that would replace
 * the first.
 */
function bansOf(declaration: PolicyDeclaration): Ban[] {
  return [
    ...RESTRICTED_PACKAGES.map((restricted) => ({
      pattern: pattern(restricted),
      exemptPaths: declaration.boundaries[restricted.boundary] ?? [],
    })),
    ...(declaration.boundaries.restrictedImports ?? []).map((own) => ({
      pattern: { group: own.group, message: own.message },
      exemptPaths: own.except ?? [],
    })),
  ];
}

/** Whether a ban is lifted for files under `value`: a path that names it, or one that covers it. */
function exemptAt(ban: Ban, value: string): boolean {
  return ban.exemptPaths.some((exempt) => exempt === value || covers(exempt, value));
}

/**
 * The configuration a project must run for this rule to mean what it declared.
 *
 * One override per declared *path*, carrying every ban that path does not exempt. Keying by
 * boundary instead would make the fixed order `mcpAdapter → mcpClientAdapter → mcpAppsAdapter`
 * into semantics nobody declared: a directory named by two boundaries would produce two
 * overrides with the same `includes`, Biome replaces a rule's options rather than merging them,
 * and the exemption the earlier boundary granted would vanish without a message —
 * materialisation succeeds, the policy verifies, and the failure arrives from the linter
 * pointing at an import line. A directory that needs both the server and the client raw package
 * is expressed by naming it under both boundaries.
 *
 * Keyed by path, that collision cannot occur: each path appears once and its override carries
 * every ban, the repository's own included, that neither this path nor a path covering it
 * exempts. Broader paths are emitted first, so a narrower override that Biome applies last is
 * the one already holding the union.
 *
 * A ban nobody is exempt from produces no override, so it applies everywhere — the strict
 * reading, and the same fail-closed answer the plugin gives when a marker is dropped.
 *
 * The file names no `$schema`: the project's own Biome reads it through `extends`, and a schema
 * URL pinned to one Biome release makes every later patch print a version mismatch for it.
 */
export function materialiseRestrictedImports(declaration: PolicyDeclaration): unknown {
  const bans = bansOf(declaration);
  const paths = [...new Set(bans.flatMap((ban) => ban.exemptPaths))].sort(
    (left, right) =>
      left.split('/').filter(Boolean).length - right.split('/').filter(Boolean).length ||
      left.localeCompare(right),
  );
  const overrides = paths.map((value) => ({
    includes: boundaryIncludes(value),
    ...rule(bans.filter((ban) => !exemptAt(ban, value)).map((ban) => ban.pattern)),
  }));
  return {
    ...rule(bans.map((ban) => ban.pattern)),
    ...(overrides.length > 0 ? { overrides } : {}),
  };
}

/** The file a project extends, beside the plugins it materialises. */
export const RESTRICTED_IMPORTS_FILE = 'restricted-imports.json';

export function renderRestrictedImports(declaration: PolicyDeclaration): string {
  return `${JSON.stringify(materialiseRestrictedImports(declaration), null, 2)}\n`;
}
