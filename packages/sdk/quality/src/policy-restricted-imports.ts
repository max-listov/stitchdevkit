import {
  AI_PROVIDER_IMPORT_MESSAGE,
  AI_PROVIDER_TEST_GLOBS,
  aiProviderRestrictedGlobs,
  normalizedAiGatewayPaths,
} from './ai-provider-boundary.ts';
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
// Canonical form of a declared exempt path or glob. Concrete paths stay unprefixed (they expand
// to both exact-file and under-directory globs); globs without a leading `**/` get `**/` so
// forms like `*.test.ts` match at every depth and deduplicate cleanly with `**/*.test.ts`.
function canonicalExemptPath(value: string): string {
  if (!value.includes('*')) return value;
  const trimmed = value.replace(/^\.\//u, '');
  return trimmed.startsWith('**/') ? trimmed : `**/${trimmed}`;
}

function boundaryIncludes(value: string): string[] {
  return value.includes('*') ? [value] : [`**/${value}`, `**/${value}/**`];
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Whether single-segment glob `outer` (`*.test.*`) guarantees matching every filename matched by
 * single-segment glob `inner` (`*.test.ts`). Replacing `*` in `inner` with NUL ensures literals
 * in `outer` only match identical literals in `inner`, never wildcards.
 */
function globSegmentCovers(outer: string, inner: string): boolean {
  const pattern = new RegExp(
    `^${outer.split('*').map(escapeRegexLiteral).join('.*')}$`,
    'u',
  );
  return pattern.test(inner.replaceAll('*', '\u0000'));
}

// Whether one declared exempt path/glob guarantees matching every file matched by another.
//
// Biome replaces `noRestrictedImports` options on the last matching override rather than merging
// them. Recognising both concrete-path containment (`src` covers `src/mcp`) and glob containment
// (`**/*.test.*` covers `**/*.test.ts`, `**/test/**` covers `**/app/test/foo.ts`) lets broader
// overrides run first while narrower overrides carry the union of every covering exemption.
function covers(outer: string, inner: string): boolean {
  if (outer === inner) return false;
  const outerIsGlob = outer.includes('*');
  const innerIsGlob = inner.includes('*');
  if (!outerIsGlob && !innerIsGlob) {
    const outerParts = outer.split('/').filter(Boolean);
    const innerParts = inner.split('/').filter(Boolean);
    if (outerParts.length >= innerParts.length) return false;
    return innerParts.some((_, index) =>
      outerParts.every((part, offset) => innerParts[index + offset] === part),
    );
  }
  if (!outerIsGlob && innerIsGlob) {
    return (
      inner.startsWith(`**/${outer}/`) ||
      inner.startsWith(`${outer}/`) ||
      inner.includes(`/${outer}/`)
    );
  }
  // Single-segment filename glob (`**/*.test.*`) covering another filename glob (`**/*.test.ts`, `**/dir/*.test.ts`).
  if (outer.startsWith('**/') && !outer.slice(3).includes('/')) {
    const outerSegment = outer.slice(3);
    const innerSegment = inner.includes('/') ? (inner.split('/').at(-1) ?? '') : inner;
    if (innerSegment === '' || innerSegment === '**') return false;
    return globSegmentCovers(outerSegment, innerSegment);
  }
  // Directory glob (`**/test/**`, `**/__tests__/**`) covering any path or glob beneath that segment.
  const dirGlob = /^\*\*\/([^/*]+)\/\*\*$/u.exec(outer);
  if (dirGlob?.[1] !== undefined) {
    const dir = dirGlob[1];
    const normalizedInner = innerIsGlob ? inner : `**/${inner}`;
    const segments = normalizedInner.split('/').filter(Boolean);
    const at = segments.indexOf(dir);
    return at !== -1 && at < segments.length - 1;
  }
  return false;
}

/** A banned import and the directories or globs that may still import it. */
interface Ban {
  readonly kind?: 'aiProviders';
  pattern: RestrictedPattern;
  exemptPaths: readonly string[];
}

/**
 * The raw packages this package bans, each exempt where the declared boundary says, followed by
 * the repository's own bans with the exemptions they name and the opt-in AI provider boundary.
 * Every kind composes the same way: a second ban is one more pattern in each override, never a
 * second override that would replace the first.
 */
function bansOf(declaration: PolicyDeclaration): Ban[] {
  const ai = declaration.aiProviders;
  return [
    ...RESTRICTED_PACKAGES.map((restricted) => ({
      pattern: pattern(restricted),
      exemptPaths: (declaration.boundaries[restricted.boundary] ?? []).map(
        canonicalExemptPath,
      ),
    })),
    ...(declaration.boundaries.restrictedImports ?? []).map((own) => ({
      pattern: { group: own.group, message: own.message },
      exemptPaths: (own.except ?? []).map(canonicalExemptPath),
    })),
    ...(ai === undefined
      ? []
      : [
          {
            kind: 'aiProviders' as const,
            pattern: {
              group: aiProviderRestrictedGlobs(ai.extraPackages),
              message: AI_PROVIDER_IMPORT_MESSAGE,
            },
            exemptPaths: [
              ...normalizedAiGatewayPaths(ai.gatewayPaths),
              ...normalizedAiGatewayPaths(declaration.scanOutside ?? []),
              ...(ai.allowDirectInTests ? AI_PROVIDER_TEST_GLOBS : []),
            ].map(canonicalExemptPath),
          },
        ]),
  ];
}

/** Whether a ban is lifted for files under `value`: a path/glob that names it, or one that covers it. */
function exemptAt(ban: Ban, value: string): boolean {
  return ban.exemptPaths.some((exempt) => exempt === value || covers(exempt, value));
}

function testIncludesUnder(value: string): string[] {
  return AI_PROVIDER_TEST_GLOBS.map((glob) => `**/${value}/${glob}`);
}

/**
 * Deterministic ordering of exempt paths/globs: whenever `covers(outer, inner)` holds, `outer`
 * precedes `inner` so Biome applies the narrower union override last. Ties break by globs before
 * concrete paths, then segment depth, then lexical order.
 */
function orderExemptPaths(paths: readonly string[]): string[] {
  const tieBreak = (left: string, right: string): number => {
    const leftGlob = left.includes('*') ? 0 : 1;
    const rightGlob = right.includes('*') ? 0 : 1;
    if (leftGlob !== rightGlob) return leftGlob - rightGlob;
    return (
      left.split('/').filter(Boolean).length - right.split('/').filter(Boolean).length ||
      left.localeCompare(right)
    );
  };
  const remaining = new Set(paths);
  const ordered: string[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter(
        (candidate) =>
          ![...remaining].some(
            (other) => other !== candidate && covers(other, candidate),
          ),
      )
      .sort(tieBreak);
    const next = ready[0] ?? [...remaining].sort(tieBreak)[0];
    if (next === undefined) break;
    ordered.push(next);
    remaining.delete(next);
  }
  return ordered;
}

export function materialiseRestrictedImports(declaration: PolicyDeclaration): unknown {
  const bans = bansOf(declaration);
  const aiBan = bans.find((ban) => ban.kind === 'aiProviders');
  const paths = orderExemptPaths([...new Set(bans.flatMap((ban) => ban.exemptPaths))]);
  const overrides = paths.flatMap((value) => {
    const active = bans.filter((ban) => !exemptAt(ban, value));
    const base = {
      includes: boundaryIncludes(value),
      ...rule(active.map((ban) => ban.pattern)),
    };
    if (
      declaration.aiProviders?.allowDirectInTests === true &&
      !value.includes('*') &&
      aiBan !== undefined &&
      active.includes(aiBan)
    ) {
      return [
        base,
        {
          includes: testIncludesUnder(value),
          ...rule(active.filter((ban) => ban !== aiBan).map((ban) => ban.pattern)),
        },
      ];
    }
    return [base];
  });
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
