import {
  identifierName,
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
import {
  type BuildPlace,
  compilesProgram,
  placeOfPath,
  placeOfShell,
} from './shell-program-compile.ts';

export const COMPILES_IN_MARKER = 'compiles-in';
export const COMPILE_ADVICE =
  'Bun writes its half-made program into the working directory, and a stopped build leaves it there: use buildBunProgram of stitchkit/service-host, which its `signal` and `timeoutMs` stop without a trace';
/** Whether a build may stand there: what is given to others may not be compiled outside its project. */
export const mayCompileIn = (place: BuildPlace | undefined, isShipped: boolean) =>
  place === 'output' || (place === 'temporary' && !isShipped);

const DETAIL = `${COMPILE_ADVICE}, start the command with \`cwd\` in node_modules/.cache (in a test also in tmpdir()), or say where it runs with // ${COMPILES_IN_MARKER}: <reason>.`;

const SHELL_CALLS = new Set(['exec', 'execSync']);
/** `-c`, also joined with other letters: `-lc`, `-euc`. */
const SHELL_TEXT_FLAG = /^-[a-z]*c$/;

/** Every value a name of the file is given, whatever its scope. */
type Bindings = ReadonlyMap<string, readonly SemanticNode[]>;

const listOf = (value: unknown): SemanticNode[] =>
  Array.isArray(value) ? value.filter(semanticNode) : [];

function calledName(node: SemanticNode): string | undefined {
  return semanticNode(node.callee)
    ? (identifierName(node.callee) ?? memberName(node.callee))
    : undefined;
}

function bindingsOf(program: SemanticNode): Bindings {
  const bindings = new Map<string, SemanticNode[]>();
  const visit = (node: SemanticNode): void => {
    const [target, value] =
      node.type === 'VariableDeclarator'
        ? [node.id, node.init]
        : node.type === 'AssignmentExpression'
          ? [node.left, node.right]
          : [];
    const name = identifierName(target);
    if (name !== undefined && semanticNode(value)) {
      const known = bindings.get(name);
      if (known) known.push(value);
      else bindings.set(name, [value]);
    }
    for (const child of semanticChildren(node)) visit(child);
  };
  visit(program);
  return bindings;
}

/**
 * The place a folder leads to. A name leads there only when every value it is ever given does, and a
 * path when it names an output folder or begins in a place that is known: `join(ROOT, tmpdir())`
 * stays in ROOT.
 */
function placeOf(
  node: SemanticNode,
  bindings: Bindings,
  seen: ReadonlySet<string> = new Set(),
): BuildPlace | undefined {
  const name = identifierName(node);
  if (name !== undefined) {
    if (seen.has(name)) return undefined;
    const within = new Set([...seen, name]);
    /* `let folder = ''` only holds the name until a hook gives it a folder. */
    const given = (bindings.get(name) ?? []).filter((value) => textOf(value) !== '');
    const places = given.map((value) => placeOf(value, bindings, within));
    if (places.includes(undefined)) return undefined;
    return places.includes('temporary') ? 'temporary' : places[0];
  }
  if (node.type === 'AwaitExpression')
    return semanticNode(node.argument)
      ? placeOf(node.argument, bindings, seen)
      : undefined;
  if (node.type === 'CallExpression') {
    if (calledName(node) === 'tmpdir') return 'temporary';
    const parts = listOf(node.arguments);
    if (parts.some((part) => placeOfPath(textOf(part) ?? '') === 'output'))
      return 'output';
    return parts[0] && placeOf(parts[0], bindings, seen);
  }
  const written = placeOfPath(textOf(node) ?? '');
  if (written !== undefined || node.type !== 'TemplateLiteral') return written;
  const [before] = listOf(node.quasis);
  const [first] = listOf(node.expressions);
  return first !== undefined && textOf(before) === ''
    ? placeOf(first, bindings, seen)
    : undefined;
}

function textOf(node: SemanticNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.type === 'Literal')
    return typeof node.value === 'string' ? node.value : undefined;
  if (node.type === 'TemplateElement') {
    const { value } = node;
    return typeof value === 'object' && value !== null && 'cooked' in value
      ? String(value.cooked)
      : undefined;
  }
  /* What is inserted reads as a name: `${bun} build` still has two words. */
  return node.type === 'TemplateLiteral'
    ? listOf(node.quasis)
        .map((quasi) => textOf(quasi) ?? '')
        .join('$BUN')
    : undefined;
}

function propertyOf(object: SemanticNode, name: string): SemanticNode | undefined {
  for (const property of listOf(object.properties)) {
    const key = semanticNode(property.key) ? property.key : undefined;
    if (key === undefined || (identifierName(key) ?? textOf(key)) !== name) continue;
    return semanticNode(property.value) ? property.value : undefined;
  }
  return undefined;
}

/** `Bun.build({ …, compile })`: it has no working directory of its own to choose. */
function buildsProgram(node: SemanticNode, bindings: Bindings, fromBun: boolean) {
  if (node.type !== 'CallExpression' || !semanticNode(node.callee)) return false;
  const { callee } = node;
  const isBuild =
    (memberName(callee) === 'build' && identifierName(callee.object) === 'Bun') ||
    (fromBun && identifierName(callee) === 'build');
  if (!isBuild) return false;
  const [given] = listOf(node.arguments);
  if (given === undefined) return false;
  const objects =
    given.type === 'ObjectExpression'
      ? [given]
      : (bindings.get(identifierName(given) ?? '') ?? []);
  return objects.some((object) => {
    const compile = propertyOf(object, 'compile');
    return compile !== undefined && compile.value !== false;
  });
}

/** `['build', '--compile', …]`, also with one of the words added under a condition. */
function namesCompileCommand(node: SemanticNode): boolean {
  if (node.type !== 'ArrayExpression') return false;
  const words = new Set<string>();
  const visit = (part: SemanticNode): void => {
    const text = textOf(part);
    if (text !== undefined) words.add(text);
    else for (const child of semanticChildren(part)) visit(child);
  };
  for (const element of listOf(node.elements)) visit(element);
  return words.has('build') && words.has('--compile');
}

/** The text a shell is given: `$` of Bun, `exec`, or what follows `-c` in a list of arguments. */
function shellTextOf(node: SemanticNode, parent: SemanticNode | undefined) {
  if (node.type === 'TaggedTemplateExpression') {
    const tag = semanticNode(node.tag) ? node.tag : undefined;
    const isShell =
      tag !== undefined && (identifierName(tag) === '$' || memberName(tag) === '$');
    return isShell && semanticNode(node.quasi) ? textOf(node.quasi) : undefined;
  }
  if (parent === undefined) return undefined;
  if (parent.type === 'CallExpression' && SHELL_CALLS.has(calledName(parent) ?? ''))
    return listOf(parent.arguments)[0] === node ? textOf(node) : undefined;
  if (parent.type !== 'ArrayExpression') return undefined;
  const elements = listOf(parent.elements);
  const before = textOf(elements[elements.indexOf(node) - 1]);
  return before !== undefined && SHELL_TEXT_FLAG.test(before) ? textOf(node) : undefined;
}

/** The working directory the nearest call around a command gives it: `cwd`, the second argument, or `.cwd()`. */
function workingDirectory(around: readonly SemanticNode[]): SemanticNode | undefined {
  for (const node of around.toReversed()) {
    if (isStatement(node)) return undefined;
    if (node.type === 'ObjectExpression') {
      const cwd = propertyOf(node, 'cwd');
      if (cwd !== undefined) return cwd;
    }
    if (node.type !== 'CallExpression') continue;
    const given = listOf(node.arguments);
    if (calledName(node) === 'cwd') return given[0];
    for (const argument of given) {
      const cwd =
        argument.type === 'ObjectExpression' ? propertyOf(argument, 'cwd') : undefined;
      if (cwd !== undefined) return cwd;
    }
    const second = given[1];
    if (second !== undefined && !/^(?:Object|Array)Expression$/.test(second.type))
      return second;
  }
  return undefined;
}

function importsBuildOfBun(program: SemanticNode): boolean {
  return listOf(program.body).some(
    (statement) =>
      statement.type === 'ImportDeclaration' &&
      semanticNode(statement.source) &&
      textOf(statement.source) === 'bun' &&
      listOf(statement.specifiers).some(({ local }) => identifierName(local) === 'build'),
  );
}

/**
 * A program compiled where the process happens to stand. Bun writes `.<hash>.bun-build`, a file as
 * large as the program, into the working directory and not beside `--outfile`; a build that is
 * stopped leaves it in the repository. `buildBunProgram` gives every build a folder of its own.
 *
 * A command passes when its working directory is visibly in `node_modules` or `dist`. A temporary
 * folder is enough for a test only: a program compiled outside the project names the home folder of
 * whoever built it. Words put together elsewhere, in another file or by `push`, are not followed.
 */
export function programsCompiledInPlace(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
  isShipped: boolean,
): MarkedHit[] {
  const passes = (place: BuildPlace | undefined) => mayCompileIn(place, isShipped);
  const candidates: MarkedCandidate[] = [];
  const bindings = bindingsOf(program);
  const fromBun = importsBuildOfBun(program);
  const visit = (
    node: SemanticNode,
    around: readonly SemanticNode[],
    statements: readonly number[],
  ): void => {
    const within =
      isStatement(node) && node.start !== undefined
        ? [...statements.slice(0, 1), node.start]
        : statements;
    const text = shellTextOf(node, around.at(-1));
    const isCommand =
      namesCompileCommand(node) ||
      (text !== undefined && compilesProgram(text) && !passes(placeOfShell(text)));
    const cwd = isCommand ? workingDirectory(around) : undefined;
    if (
      buildsProgram(node, bindings, fromBun) ||
      (isCommand && !passes(cwd && placeOf(cwd, bindings)))
    )
      candidates.push({ node, statements: within });
    else
      for (const child of semanticChildren(node)) visit(child, [...around, node], within);
  };
  visit(program, [], []);
  return unexplainedHits({
    source,
    comments,
    marker: COMPILES_IN_MARKER,
    candidates,
    detail: DETAIL,
  });
}
