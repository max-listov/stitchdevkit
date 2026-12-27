import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import {
  AI_PROVIDER_MODEL_HEURISTIC_ARG_REGEX,
  AI_PROVIDER_TEST_FILENAME_REGEX,
  aiProviderRequireRegex,
  aiProviderUrlRegex,
  normalizedAiGatewayPaths,
} from './ai-provider-boundary.ts';
import { adoptedRules, type PolicyDeclaration } from './policy-declaration.ts';

/**
 * Rules are shipped as templates and materialised against a project's
 * declaration. A template carries markers where a boundary belongs; nothing in
 * this package knows any project's directory names.
 */
const MARKERS: Record<
  | 'uiPrimitives'
  | 'mcpAdapter'
  | 'mcpClientAdapter'
  | 'mcpAppsAdapter'
  | 'apiPathPrefix'
  | 'aiGatewayPaths'
  | 'aiRequirePattern'
  | 'aiUrlPattern'
  | 'aiModelHeuristicArgPattern',
  string
> = {
  uiPrimitives: '%%boundary:uiPrimitives%%',
  mcpAdapter: '%%boundary:mcpAdapter%%',
  mcpClientAdapter: '%%boundary:mcpClientAdapter%%',
  mcpAppsAdapter: '%%boundary:mcpAppsAdapter%%',
  apiPathPrefix: '%%boundary:apiPathPrefix%%',
  aiGatewayPaths: '%%boundary:aiGatewayPaths%%',
  aiRequirePattern: '%%aiProviders:requirePattern%%',
  aiUrlPattern: '%%aiProviders:urlPattern%%',
  aiModelHeuristicArgPattern: '%%aiProviders:modelHeuristicArgPattern%%',
};

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * A directory boundary as a filename clause, or nothing at all when the project
 * declares no such directory — an empty alternation would match everything and
 * silently disable the rule.
 */
function directoryClause(indent: string, directories: string[]): string | null {
  if (directories.length === 0) return null;
  const alternation = directories.map(escapeForRegex).sort().join('|');
  return `${indent}not $filename <: r".*/(?:${alternation})(?:/.*)?$",`;
}

/**
 * A rule that only exists for a boundary a project has. A block is dropped whole
 * when its boundary is not declared: a project without a contract API or without
 * `rules.aiProviders` should not have to invent placeholders so that a rule can compile.
 */
function dropUndeclaredBlocks(
  template: string,
  blocks: Readonly<Record<string, boolean>>,
): string {
  const lines: string[] = [];
  let skipping = false;
  for (const line of template.split('\n')) {
    const start = /%%block:([A-Za-z0-9_-]+)%%/u.exec(line);
    if (start?.[1] !== undefined) {
      skipping = blocks[start[1]] !== true;
      continue;
    }
    if (line.includes('%%endblock%%')) {
      skipping = false;
      continue;
    }
    if (!skipping) lines.push(line);
  }
  return lines.join('\n');
}

function materialisePlugin(template: string, declaration: PolicyDeclaration): string {
  const ai = declaration.aiProviders;
  const lines: string[] = [];
  const withBlocks = dropUndeclaredBlocks(template, {
    apiPathPrefix: declaration.boundaries.apiPathPrefix !== null,
    aiProviders: ai !== undefined,
  });
  const aiRequire = ai === undefined ? '' : aiProviderRequireRegex(ai.extraPackages);
  const aiUrls = ai === undefined ? '' : aiProviderUrlRegex(ai.extraProviderUrls);
  for (const line of withBlocks.split('\n')) {
    const indent = line.slice(0, line.length - line.trimStart().length);
    if (line.includes(MARKERS.uiPrimitives)) {
      const clause = directoryClause(indent, declaration.boundaries.uiPrimitives);
      if (clause !== null) lines.push(clause);
      continue;
    }
    if (line.includes(MARKERS.mcpAdapter)) {
      const clause = directoryClause(indent, declaration.boundaries.mcpAdapter);
      if (clause !== null) lines.push(clause);
      continue;
    }
    if (line.includes(MARKERS.mcpClientAdapter)) {
      const clause = directoryClause(
        indent,
        declaration.boundaries.mcpClientAdapter ?? [],
      );
      if (clause !== null) lines.push(clause);
      continue;
    }
    if (line.includes(MARKERS.mcpAppsAdapter)) {
      const clause = directoryClause(indent, declaration.boundaries.mcpAppsAdapter ?? []);
      if (clause !== null) lines.push(clause);
      continue;
    }
    if (line.includes(MARKERS.aiGatewayPaths)) {
      if (ai !== undefined) {
        const exemptPaths = [
          ...new Set([
            ...normalizedAiGatewayPaths(ai.gatewayPaths),
            ...normalizedAiGatewayPaths(declaration.scanOutside ?? []),
          ]),
        ];
        const clause = directoryClause(indent, exemptPaths);
        if (clause !== null) lines.push(clause);
        if (ai.allowDirectInTests === true) {
          lines.push(`${indent}not $filename <: r"${AI_PROVIDER_TEST_FILENAME_REGEX}",`);
        }
      }
      continue;
    }
    const prefix = declaration.boundaries.apiPathPrefix;
    let rendered =
      prefix === null
        ? line
        : line.replaceAll(MARKERS.apiPathPrefix, escapeForRegex(prefix));
    if (ai !== undefined) {
      rendered = rendered
        .replaceAll(MARKERS.aiRequirePattern, aiRequire)
        .replaceAll(MARKERS.aiUrlPattern, aiUrls)
        .replaceAll(
          MARKERS.aiModelHeuristicArgPattern,
          AI_PROVIDER_MODEL_HEURISTIC_ARG_REGEX,
        );
    }
    lines.push(rendered);
  }
  return lines.join('\n');
}

export function templateNames(packageRoot: string): string[] {
  return readdirSync(resolve(packageRoot, 'plugins'))
    .filter((entry) => entry.endsWith('.grit'))
    .sort();
}

/**
 * Whether a rule's text depends on the project's boundaries. Only such a rule is written into the
 * project; every other rule is read by the linter from the installed package, so a copy of it
 * could only drift from the package or sit unchanged beside it.
 */
export function isParametrised(template: string): boolean {
  return /%%(?:boundary|block):/u.test(template);
}

/**
 * The rules written into a project, by file name. Named here because the directory they are in is read
 * from a project's configuration where the templates themselves may be out of reach (a compiled node
 * program); a test holds the list to the templates.
 */
export const PARAMETRISED_RULES: ReadonlySet<string> = new Set([
  'no-native-inline-style.grit',
  'no-raw-ui-primitives.grit',
  'stitchkit-consumer-contract.grit',
]);

/** The shipped rules of one kind that the declaration has not deferred. */
function adoptedOfKind(input: {
  declaration: PolicyDeclaration;
  packageRoot: string;
  parametrised: boolean;
}): string[] {
  return adoptedRules(input.declaration, templateNames(input.packageRoot)).filter(
    (name) =>
      isParametrised(
        readFileSync(resolve(input.packageRoot, 'plugins', name), 'utf8'),
      ) === input.parametrised,
  );
}

/** Adopted rules the linter reads from the installed package, by file name. */
export function packagePluginNames(input: {
  declaration: PolicyDeclaration;
  packageRoot: string;
}): string[] {
  return adoptedOfKind({ ...input, parametrised: false });
}

/**
 * Where a project's Biome configuration names a rule that is read from the installed package.
 * Biome loads a plugin by a path and not by a package specifier, so the path goes through the
 * `node_modules` link the package manager keeps.
 */
export function packagePluginPath(name: string): string {
  return `./node_modules/${DEVKIT_PACKAGE_NAME}/quality/plugins/${name}`;
}

/** The rules written into the project: those adopted and parametrised by its boundaries, deterministic. */
export function materialisePolicy(input: {
  declaration: PolicyDeclaration;
  packageRoot: string;
}): Map<string, string> {
  const materialised = new Map<string, string>();
  for (const name of adoptedOfKind({ ...input, parametrised: true })) {
    const template = readFileSync(resolve(input.packageRoot, 'plugins', name), 'utf8');
    materialised.set(name, materialisePlugin(template, input.declaration));
  }
  return materialised;
}
