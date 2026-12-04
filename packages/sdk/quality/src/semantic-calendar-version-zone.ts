import path from 'node:path';
import { lineOf, type SemanticNode, snippetAt } from './semantic-ast.ts';
import { TEST_FILE } from './semantic-test-weakening.ts';

/**
 * Flags non-UTC calendar version strategy declarations and secondary non-UTC release/version
 * time zone literals written outside the release engine. Release version dates are UTC
 * identifiers across the family; changing an operator's location must never shift release dates.
 */

export interface CalendarVersionZoneHit {
  readonly line: number;
  readonly snippet: string;
  readonly detail: string;
}

const UTC_ZONE = 'UTC';
const TEST_DIRECTORY = /(?:^|\/)(?:test|tests)\//;
const RELEASE_ZONE_NAME = /(?:release|version)[a-z0-9_]*(?:time_?zone|tz)$/i;
const RELEASE_DAY_CONTEXT = /(?:release|version)[-_.]?(?:day|date|plan|strategy|config)/i;

function isNode(value: unknown): value is SemanticNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function propertyKeyName(property: SemanticNode): string | null {
  if (property.type !== 'Property' || property.computed === true) return null;
  const key = property.key;
  if (!isNode(key)) return null;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function unwrapExpression(node: unknown): SemanticNode | null {
  let current = node;
  while (isNode(current)) {
    if (
      current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'ParenthesizedExpression'
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
  return null;
}

function staticStringValue(node: unknown): string | null {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;
  if (unwrapped.type === 'Literal' && typeof unwrapped.value === 'string')
    return unwrapped.value;
  if (
    unwrapped.type === 'TemplateLiteral' &&
    Array.isArray(unwrapped.expressions) &&
    unwrapped.expressions.length === 0 &&
    Array.isArray(unwrapped.quasis) &&
    unwrapped.quasis.length === 1
  ) {
    const quasi = unwrapped.quasis[0];
    if (isNode(quasi) && isNode(quasi.value) && typeof quasi.value.cooked === 'string') {
      return quasi.value.cooked;
    }
  }
  return null;
}

function resolveStringLiteral(
  node: unknown,
  constStrings: ReadonlyMap<string, string>,
): { value: string; viaIdentifier: string | null } | null {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;
  const direct = staticStringValue(unwrapped);
  if (direct !== null) return { value: direct, viaIdentifier: null };
  if (unwrapped.type === 'Identifier' && typeof unwrapped.name === 'string') {
    const bound = constStrings.get(unwrapped.name);
    if (bound !== undefined) return { value: bound, viaIdentifier: unwrapped.name };
  }
  return null;
}

function objectProperty(object: SemanticNode, name: string): SemanticNode | null {
  if (object.type !== 'ObjectExpression' || !Array.isArray(object.properties)) {
    return null;
  }
  for (const prop of object.properties) {
    if (isNode(prop) && propertyKeyName(prop) === name) return prop;
  }
  return null;
}

function collectConstStrings(program: SemanticNode): Map<string, string> {
  const result = new Map<string, string>();
  const visit = (node: unknown): void => {
    if (!isNode(node)) return;
    if (
      node.type === 'VariableDeclaration' &&
      node.kind === 'const' &&
      Array.isArray(node.declarations)
    ) {
      for (const decl of node.declarations) {
        if (!isNode(decl) || decl.type !== 'VariableDeclarator') continue;
        if (!isNode(decl.id) || decl.id.type !== 'Identifier') continue;
        if (typeof decl.id.name !== 'string') continue;
        const value = staticStringValue(decl.init);
        if (value !== null) result.set(decl.id.name, value);
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (Array.isArray(child)) {
        for (const item of child) visit(item);
      } else {
        visit(child);
      }
    }
  };
  visit(program);
  return result;
}

function functionNameOf(node: SemanticNode): string | null {
  if (
    node.type === 'FunctionDeclaration' &&
    isNode(node.id) &&
    node.id.type === 'Identifier' &&
    typeof node.id.name === 'string'
  ) {
    return node.id.name;
  }
  return null;
}

function isDateFormatCallee(callee: unknown): boolean {
  if (!isNode(callee)) return false;
  if (callee.type === 'MemberExpression' && isNode(callee.property)) {
    if (callee.property.type === 'Identifier') {
      return (
        callee.property.name === 'DateTimeFormat' ||
        callee.property.name === 'toLocaleDateString'
      );
    }
  }
  return false;
}

export function findCalendarVersionZoneHits(input: {
  file: string;
  source: string;
  program: SemanticNode;
}): CalendarVersionZoneHit[] {
  const { file, source, program } = input;
  const normalized = file.replaceAll('\\', '/');
  if (
    TEST_FILE.test(normalized) ||
    TEST_DIRECTORY.test(normalized) ||
    /\.d\.[cm]?ts$/u.test(normalized)
  )
    return [];

  const constStrings = collectConstStrings(program);
  const reportedOffsets = new Set<number>();
  const reportedZoneIdentifiers = new Set<string>();
  const hits: CalendarVersionZoneHit[] = [];
  const fileInReleaseContext = RELEASE_DAY_CONTEXT.test(path.basename(file));

  const record = (node: SemanticNode, detail: string): void => {
    const start = node.start ?? 0;
    if (reportedOffsets.has(start)) return;
    reportedOffsets.add(start);
    hits.push({
      line: lineOf(source, start),
      snippet: snippetAt(source, start, node.end ?? start),
      detail,
    });
  };

  const inspectStrategyObject = (
    obj: SemanticNode,
    requireCalendarKind: boolean,
  ): void => {
    const tzProp = objectProperty(obj, 'timeZone');
    if (!tzProp) return;
    if (requireCalendarKind) {
      const kindProp = objectProperty(obj, 'kind');
      const kind = kindProp ? resolveStringLiteral(kindProp.value, constStrings) : null;
      if (kind?.value !== 'calendar') return;
    }
    const resolved = resolveStringLiteral(tzProp.value, constStrings);
    if (resolved !== null && resolved.value !== '' && resolved.value !== UTC_ZONE) {
      record(
        tzProp,
        `Calendar version strategy declares timeZone "${resolved.value}" instead of "UTC". Omit timeZone (defaults to UTC) or set "UTC".`,
      );
    }
  };

  const visit = (node: unknown, inReleaseFunction: boolean): void => {
    if (!isNode(node)) return;

    const fnName = functionNameOf(node);
    const nextReleaseContext =
      inReleaseFunction || (fnName !== null && RELEASE_DAY_CONTEXT.test(fnName));

    if (node.type === 'Property' && propertyKeyName(node) === 'versionStrategy') {
      const strategyValue = unwrapExpression(node.value);
      if (strategyValue?.type === 'ObjectExpression') {
        inspectStrategyObject(strategyValue, false);
      }
    }

    if (node.type === 'ObjectExpression') {
      inspectStrategyObject(node, true);
    }

    if (
      node.type === 'VariableDeclarator' &&
      isNode(node.id) &&
      node.id.type === 'Identifier' &&
      typeof node.id.name === 'string' &&
      RELEASE_ZONE_NAME.test(node.id.name)
    ) {
      const value = staticStringValue(node.init);
      if (value !== null && value !== '' && value !== UTC_ZONE) {
        reportedZoneIdentifiers.add(node.id.name);
        record(
          node,
          `Secondary release/version time zone literal "${value}" in ${node.id.name}; calendar version dates must use UTC.`,
        );
      }
    }

    if (
      (node.type === 'CallExpression' || node.type === 'NewExpression') &&
      Array.isArray(node.arguments)
    ) {
      if (
        node.type === 'CallExpression' &&
        isNode(node.callee) &&
        node.callee.type === 'Identifier' &&
        node.callee.name === 'planCalendarVersion'
      ) {
        const firstArg = node.arguments[0];
        if (isNode(firstArg) && firstArg.type === 'ObjectExpression') {
          inspectStrategyObject(firstArg, false);
        }
      }
      if (
        (fileInReleaseContext || nextReleaseContext) &&
        isDateFormatCallee(node.callee)
      ) {
        for (const arg of node.arguments) {
          if (!isNode(arg) || arg.type !== 'ObjectExpression') continue;
          const tzProp = objectProperty(arg, 'timeZone');
          if (!tzProp) continue;
          const resolved = resolveStringLiteral(tzProp.value, constStrings);
          if (
            resolved !== null &&
            resolved.value !== '' &&
            resolved.value !== UTC_ZONE &&
            (resolved.viaIdentifier === null ||
              !reportedZoneIdentifiers.has(resolved.viaIdentifier))
          ) {
            record(
              tzProp,
              `Release/version day formatter declares non-UTC timeZone "${resolved.value}"; calendar version dates must use UTC.`,
            );
          }
        }
      }
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (Array.isArray(child)) {
        for (const item of child) visit(item, nextReleaseContext);
      } else {
        visit(child, nextReleaseContext);
      }
    }
  };

  visit(program, false);
  return hits;
}
