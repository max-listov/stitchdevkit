import {
  memberName,
  type SemanticNode,
  type SourceComment,
  semanticChildren,
  semanticNode,
} from './semantic-ast.ts';
import {
  isStatement,
  type MarkedCandidate,
  type MarkedHit,
  unexplainedHits,
} from './semantic-marked-hits.ts';

const MARKER = 'service-app-place';
/** The app of a service in an Applications folder, in one path. */
const SERVICE_APP_PATH = /(?:^|\/)Applications\/[^/]* Service\.app(?:\/|$)/;
const APPLICATIONS_FOLDER = /(?:^|\/)Applications\/?$/;
const SERVICE_APP = /^[^/]* Service\.app(?:\/|$)/;
const PATH_CALLS = new Set(['join', 'resolve']);

/** The text of a string, with what a template inserts read as a name. */
function textOf(node: unknown): string | undefined {
  if (!semanticNode(node)) return undefined;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type !== 'TemplateLiteral' || !Array.isArray(node.quasis)) return undefined;
  return node.quasis
    .map((quasi: unknown) => {
      const value = semanticNode(quasi) ? quasi.value : undefined;
      return typeof value === 'object' && value !== null && 'cooked' in value
        ? String(value.cooked)
        : '';
    })
    .join('name');
}

function calledName(node: SemanticNode): string | undefined {
  const { callee } = node;
  if (!semanticNode(callee)) return undefined;
  return callee.type === 'Identifier' ? String(callee.name) : memberName(callee);
}

/** `join(home, 'Applications', 'Home Service.app')`: the folder and the app as two arguments. */
function joinsServiceApp(node: SemanticNode): boolean {
  if (node.type !== 'CallExpression' || !PATH_CALLS.has(calledName(node) ?? ''))
    return false;
  const parts = (Array.isArray(node.arguments) ? node.arguments : []).map(textOf);
  return parts.some(
    (part, index) =>
      part !== undefined &&
      APPLICATIONS_FOLDER.test(part) &&
      SERVICE_APP.test(parts[index + 1] ?? ''),
  );
}

function collect(
  node: SemanticNode,
  statementStart: number,
  found: MarkedCandidate[],
): void {
  const start = isStatement(node) ? (node.start ?? statementStart) : statementStart;
  if (SERVICE_APP_PATH.test(textOf(node) ?? '') || joinsServiceApp(node))
    found.push({ node, statements: [start] });
  for (const child of semanticChildren(node)) collect(child, start, found);
}

/**
 * The app of a background service placed in `/Applications` or `~/Applications`. It has no window,
 * and macOS lists it beside the product's own app all the same: `LSBackgroundOnly` does not take it
 * out of Spotlight or the list of apps, a place outside those folders does.
 */
export function serviceAppsInApplications(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
): MarkedHit[] {
  const candidates: MarkedCandidate[] = [];
  collect(program, 0, candidates);
  return unexplainedHits({
    source,
    comments,
    marker: MARKER,
    candidates,
    detail: `Put it into ~/.local/libexec, or say why this place is named: // ${MARKER}: <reason>.`,
  });
}
