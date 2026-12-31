import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { parseSync } from 'oxc-parser';
import {
  identifierName,
  lineOf,
  memberName,
  type SemanticNode,
  semanticChildren,
  semanticNode,
  snippetAt,
} from './semantic-ast.ts';
import type { WorkspaceModuleFinding } from './semantic-unused-exports.ts';
import type { WorkspaceModules } from './semantic-workspace-modules.ts';

const CLIENTS = 'createLocalClientStore';
const DECLARATION = 'defineAccess';
const SERVICE_MODULES: ReadonlySet<string> = new Set([
  'stitchkit/local-service',
  'stitchkit/local-service/contract',
]);
const EXAMPLE = '"Rights" in llms/local-service.txt of stitchkit';

const UNDECLARED = `This service lets other programs in and does not say with defineAccess of stitchkit/local-service/contract what one may do, where and for how long: declare it and ask createLocalAccessStore before each action, see ${EXAMPLE}.`;
const LISTED = `A list of words in the policy of a client is a right to everything of that name: make each word an ability of defineAccess, given for one place, one action and a time, see ${EXAMPLE}.`;

const FUNCTIONS = new Set([
  'ArrowFunctionExpression',
  'FunctionExpression',
  'FunctionDeclaration',
]);
/** `value as T`, `value satisfies T`, `value!`: the value is under `expression`. */
const TYPED_VALUES = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
]);
const LISTS = new Set(['array', 'set', 'record', 'partialRecord']);

/** The nodes under `node` without the names of its properties: `{ rights: … }`, `policy.shape`. */
const valuesIn = (node: SemanticNode): readonly SemanticNode[] =>
  semanticChildren(node).filter(
    (child) => node.computed === true || (child !== node.key && child !== node.property),
  );

/** The top of one module: what it imports under which name, and the value of each constant. */
interface ModuleTop {
  readonly file: string;
  readonly source: string;
  readonly program: SemanticNode;
  readonly imports: ReadonlyMap<string, { from: string; name: string }>;
  readonly values: ReadonlyMap<string, SemanticNode>;
}

/** An expression and the module its names are read in. */
interface Placed {
  readonly top: ModuleTop;
  readonly node: SemanticNode;
}

const nodesOf = (value: unknown): SemanticNode[] =>
  Array.isArray(value) ? value.filter(semanticNode) : [];

const textOf = (node: unknown): string | undefined =>
  semanticNode(node) && typeof node.value === 'string' ? node.value : undefined;

function readTop(file: string): ModuleTop | null {
  const source = readFileSync(file, 'utf8');
  const { errors, program } = parseSync(file, source);
  if (errors.length > 0 || !semanticNode(program)) return null;
  const imports = new Map<string, { from: string; name: string }>();
  const values = new Map<string, SemanticNode>();
  for (const statement of nodesOf(program.body)) {
    const from = textOf(statement.source);
    if (statement.type === 'ImportDeclaration' && from !== undefined)
      for (const item of nodesOf(statement.specifiers)) {
        const local = identifierName(item.local);
        const name =
          item.type === 'ImportNamespaceSpecifier'
            ? '*'
            : item.type === 'ImportDefaultSpecifier'
              ? 'default'
              : (identifierName(item.imported) ?? textOf(item.imported));
        if (local !== undefined && name !== undefined) imports.set(local, { from, name });
      }
    const declared = semanticNode(statement.declaration)
      ? statement.declaration
      : statement;
    for (const item of nodesOf(declared.declarations)) {
      const name = identifierName(item.id);
      if (name !== undefined && semanticNode(item.init)) values.set(name, item.init);
    }
  }
  return { file, source, program, imports, values };
}

/** The calls of `name` that a module takes from the local service of StitchKit. */
function serviceCalls(top: ModuleTop, name: string): SemanticNode[] {
  const calls: SemanticNode[] = [];
  const isNamed = (callee: unknown): boolean => {
    if (!semanticNode(callee)) return false;
    const direct = identifierName(callee);
    const local = direct ?? identifierName(callee.object);
    const taken = local === undefined ? undefined : top.imports.get(local);
    if (taken === undefined || !SERVICE_MODULES.has(taken.from)) return false;
    return direct === undefined
      ? taken.name === '*' && memberName(callee) === name
      : taken.name === name;
  };
  const visit = (node: SemanticNode): void => {
    if (node.type === 'CallExpression' && isNamed(node.callee)) calls.push(node);
    for (const child of semanticChildren(node)) visit(child);
  };
  visit(top.program);
  return calls;
}

/** Reads a schema through the constants, imports and re-exports of the repository it is made of. */
class SchemaReader {
  private readonly tops = new Map<string, ModuleTop | null>();

  constructor(private readonly workspace: WorkspaceModules) {}

  top(file: string): ModuleTop | null {
    let top = this.tops.get(file);
    if (top === undefined) {
      top = readTop(file);
      this.tops.set(file, top);
    }
    return top;
  }

  /** The value a name stands for in a module, wherever in the repository it is written. */
  named(top: ModuleTop, name: string, seen = new Set<string>()): Placed | null {
    const node = top.values.get(name);
    if (node) return { top, node };
    const taken = top.imports.get(name);
    const file = taken ? this.workspace.resolve(top.file, taken.from) : null;
    return taken && file !== null ? this.exported(file, taken.name, seen) : null;
  }

  /** The lists of words a schema holds: `z.array(z.enum([…]))` and the other ways to write one. */
  lists(from: Placed): Placed[] {
    const found: Placed[] = [];
    const seen = new Set<SemanticNode>();
    const visit = ({ top, node }: Placed): void => {
      if (seen.has(node) || FUNCTIONS.has(node.type)) return;
      seen.add(node);
      const name = identifierName(node);
      if (name !== undefined) {
        const value = this.named(top, name);
        if (value) visit(value);
      } else if (TYPED_VALUES.has(node.type)) {
        if (semanticNode(node.expression)) visit({ top, node: node.expression });
      } else if (node.type.startsWith('TS')) return;
      else if (this.isListOfWords({ top, node })) found.push({ top, node });
      else for (const child of valuesIn(node)) visit({ top, node: child });
    };
    visit(from);
    return found;
  }

  private exported(file: string, name: string, seen: Set<string>): Placed | null {
    const key = `${file}\0${name}`;
    const module = seen.has(key) ? null : this.workspace.module(file);
    seen.add(key);
    if (!module) return null;
    const own = module.exports.get(name);
    if (own?.kind === 'local') {
      const top = this.top(file);
      return top && this.named(top, own.local, seen);
    }
    const next = own
      ? [{ from: own.from, name: own.imported }]
      : module.stars.map((from) => ({ from, name }));
    for (const step of next) {
      const target = this.workspace.resolve(file, step.from);
      const value = target === null ? null : this.exported(target, step.name, seen);
      if (value) return value;
    }
    return null;
  }

  private isListOfWords({ top, node }: Placed): boolean {
    if (node.type !== 'CallExpression' || !semanticNode(node.callee)) return false;
    const method = memberName(node.callee) ?? '';
    const [first] = nodesOf(node.arguments);
    if (!LISTS.has(method)) return false;
    /* `z.array(word)`, and `word.array()` without an argument. */
    const words = first ?? (method === 'array' ? node.callee.object : undefined);
    return semanticNode(words) && this.isWord({ top, node: words });
  }

  /** Whether a schema is one word of a written list: `z.enum`, a literal, a union of them. */
  private isWord({ top, node }: Placed, depth = 0): boolean {
    if (depth > 20) return false;
    const next = (value: SemanticNode, place = top) =>
      this.isWord({ top: place, node: value }, depth + 1);
    const name = identifierName(node);
    if (name !== undefined) {
      const value = this.named(top, name);
      return value !== null && next(value.node, value.top);
    }
    if (node.type !== 'CallExpression' || !semanticNode(node.callee)) return false;
    const method = memberName(node.callee);
    const [first] = nodesOf(node.arguments);
    if (method === 'enum' || method === 'nativeEnum') return true;
    if (method === 'literal')
      return first?.type === 'ArrayExpression' || textOf(first) !== undefined;
    if (method === 'union') {
      const options = nodesOf(first?.elements);
      return options.length > 0 && options.every((option) => next(option));
    }
    /* `z.enum([…]).describe('…')`: what the word is stands at the beginning of the chain. */
    return semanticNode(node.callee.object) && next(node.callee.object);
  }
}

/** The value of `policySchema` in the options of a client store. */
function policyOf(
  reader: SchemaReader,
  top: ModuleTop,
  call: SemanticNode,
): Placed | null {
  const [argument] = nodesOf(call.arguments);
  const name = identifierName(argument);
  const options =
    name === undefined ? argument && { top, node: argument } : reader.named(top, name);
  if (!options) return null;
  const property = nodesOf(options.node.properties).find(
    ({ key }) => (identifierName(key) ?? textOf(key)) === 'policySchema',
  );
  return semanticNode(property?.value)
    ? { top: options.top, node: property.value }
    : null;
}

/**
 * A local service that lets other programs in keeps what each may do in one shape: who, where, which
 * ability, which action and for how long. A list of words of its own beside the clients has no place
 * and no end, so `camera` opens every camera for good, and the next product writes the same again.
 *
 * Found by the client store of StitchKit: a repository that opens one and never calls `defineAccess`,
 * and a policy of a client that carries a list of words.
 */
export function findClientRightsByHand(
  workspace: WorkspaceModules,
  files: readonly string[],
  isProductSource: (relativePath: string) => boolean,
): WorkspaceModuleFinding[] {
  const reader = new SchemaReader(workspace);
  const isProduct = (file: string) => isProductSource(relative(workspace.root, file));
  /** The calls in the files that import from the local service at all, which are few. */
  const callsIn = (candidates: readonly string[], name: string) =>
    candidates.flatMap((file) => {
      const uses = isProduct(file) ? (workspace.module(file)?.uses ?? []) : [];
      const top = uses.some(({ from }) => SERVICE_MODULES.has(from))
        ? reader.top(file)
        : null;
      return top ? serviceCalls(top, name).map((node): Placed => ({ top, node })) : [];
    });
  const stores = callsIn(files, CLIENTS);
  if (stores.length === 0) return [];
  const at = ({ top, node }: Placed, detail: string): WorkspaceModuleFinding => ({
    file: top.file,
    line: lineOf(top.source, node.start ?? 0),
    snippet: snippetAt(top.source, node.start ?? 0, node.end ?? 0),
    detail,
  });
  const undeclared =
    callsIn(workspace.allFiles(), DECLARATION).length === 0
      ? stores.map((store) => at(store, UNDECLARED))
      : [];
  /* Two stores may share one policy: its list is one finding. */
  const lists = new Map<SemanticNode, Placed>();
  for (const { top, node } of stores) {
    const policy = policyOf(reader, top, node);
    for (const list of policy ? reader.lists(policy) : []) lists.set(list.node, list);
  }
  return [...undeclared, ...[...lists.values()].map((list) => at(list, LISTED))];
}
