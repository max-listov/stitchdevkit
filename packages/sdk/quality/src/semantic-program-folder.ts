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

const MARKER = 'program-folder';
/** What `programFolders` answers for a program of one account, as a path below its home. */
const ACCOUNT_FOLDER =
  /^\/*(?:\.config(?!\/systemd\/)|\.cache|\.local\/(?:share|state)|Library\/(?:Application Support|Caches|Logs))(?:\/|$)/;
const MACHINE_FOLDER = /^\/(?:etc|var\/lib|var\/cache)\/([^/]+)(?:\/|$)/;
const XDG_FOLDER = /^XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME$/;
const HOME_NAME = /^home(?:Dir(?:ectory)?|Folder|Path)?$/i;
const PATH_CALLS = new Set(['join', 'resolve']);

function calledName(node: SemanticNode): string | undefined {
  const { callee } = node;
  if (!semanticNode(callee)) return undefined;
  return callee.type === 'Identifier' ? String(callee.name) : memberName(callee);
}

const nameOf = (node: SemanticNode): string | undefined =>
  node.type === 'Identifier' ? String(node.name) : memberName(node);

/** Whether an expression is the home of an account: `homedir()`, `HOME`, or a value called home. */
function isHome(node: unknown): boolean {
  if (!semanticNode(node)) return false;
  if (node.type === 'CallExpression') return calledName(node) === 'homedir';
  if (node.type === 'LogicalExpression') return isHome(node.left) || isHome(node.right);
  return HOME_NAME.test(nameOf(node) ?? '');
}

const literalOf = (node: unknown): string | undefined =>
  semanticNode(node) && node.type === 'Literal' && typeof node.value === 'string'
    ? node.value
    : undefined;

function quasiText(quasi: unknown): string {
  const value = semanticNode(quasi) ? quasi.value : undefined;
  return typeof value === 'object' && value !== null && 'cooked' in value
    ? String(value.cooked)
    : '';
}

/** `join(homedir(), '.local', 'share', 'app')`: the parts after the home, read as one path. */
function joinedBelowHome(node: SemanticNode): string | undefined {
  if (node.type !== 'CallExpression' || !PATH_CALLS.has(calledName(node) ?? ''))
    return undefined;
  const parts = Array.isArray(node.arguments) ? node.arguments : [];
  const home = parts.findIndex(isHome);
  if (home === -1) return undefined;
  return parts
    .slice(home + 1)
    .map((part) => literalOf(part) ?? 'name')
    .join('/');
}

/** `${home}/.config/app`: the text after the home, with what else is inserted read as a name. */
function templateBelowHome(node: SemanticNode): string | undefined {
  if (node.type !== 'TemplateLiteral') return undefined;
  const { expressions, quasis } = node;
  if (!Array.isArray(expressions) || !Array.isArray(quasis)) return undefined;
  const [before, ...after] = quasis.map(quasiText);
  return before === '' && isHome(expressions[0]) ? after.join('name') : undefined;
}

function namesOwnFolder(node: SemanticNode, programs: ReadonlySet<string>): boolean {
  if (ACCOUNT_FOLDER.test(joinedBelowHome(node) ?? templateBelowHome(node) ?? ''))
    return true;
  const text =
    literalOf(node) ??
    (node.type === 'TemplateLiteral' && Array.isArray(node.quasis)
      ? quasiText(node.quasis[0])
      : undefined);
  if (XDG_FOLDER.test(memberName(node) ?? '')) return true;
  return programs.has(MACHINE_FOLDER.exec(text ?? '')?.[1] ?? '');
}

/**
 * A folder of the program put together by hand. A command in a terminal and the service beside it
 * then easily work with different files: `HOME` and `XDG_*` differ between them, and one of two
 * places is always changed first. `programFolders` of `stitchkit/program` answers both the same.
 *
 * A folder under the home counts whoever it belongs to, because its name is seldom written out; a
 * folder of the machine counts when it is called as a program of this repository.
 */
export function programFoldersByHand(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
  programs: ReadonlySet<string>,
): MarkedHit[] {
  const candidates: MarkedCandidate[] = [];
  /* A reason stands on the statement, or once above the function that is the exception. */
  const visit = (node: SemanticNode, around: readonly number[]): void => {
    const statements =
      isStatement(node) && node.start !== undefined
        ? [...around.slice(0, 1), node.start]
        : around;
    if (namesOwnFolder(node, programs)) candidates.push({ node, statements });
    else for (const child of semanticChildren(node)) visit(child, statements);
  };
  visit(program, []);
  return unexplainedHits({
    source,
    comments,
    marker: MARKER,
    candidates,
    detail: `Take it from programFolders of stitchkit/program; the folder of another program needs // ${MARKER}: <reason>.`,
  });
}
