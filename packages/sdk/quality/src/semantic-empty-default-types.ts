import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { parseSync } from 'oxc-parser';

interface AstNode {
  type: string;
  [key: string]: unknown;
}

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function nameOf(node: unknown): string | null {
  return isNode(node) && node.type === 'Identifier' && typeof node.name === 'string'
    ? node.name
    : null;
}

function sourceOf(node: AstNode): string | null {
  return isNode(node.source) && typeof node.source.value === 'string'
    ? node.source.value
    : null;
}

/** The parsed module a type is read from: its statements and where it lives. */
export interface TypeModule {
  file: string;
  body: readonly unknown[];
}

/** A named type with the module that declares it, so its own names resolve where they are written. */
interface Declared {
  node: AstNode;
  module: TypeModule;
}

/** How many re-exports and imports a name is followed through before it counts as unread. */
const RESOLUTION_DEPTH = 8;
const MODULE_EXTENSION = /\.[cm]?[jt]sx?$/;

/**
 * Reads the declarations of a file's named types and those it imports by relative path or from a
 * package of the same workspace, parsing each module once. A name it cannot read (a registry
 * package, a path alias, a schema's inferred type, a file it cannot parse) is unread, and the scan
 * says it did not check the default rather than naming it.
 */
export class TypeDeclarations {
  private readonly modules = new Map<string, TypeModule | null>();
  /** How often another module was asked for a name: what is said then depends on that one too. */
  asked = 0;

  module(file: string, body?: readonly unknown[]): TypeModule | null {
    const known = this.modules.get(file);
    if (known !== undefined) return known;
    let module: TypeModule | null = null;
    if (body) module = { file, body };
    else {
      const parsed = parseSync(file, readFileSync(file, 'utf8'));
      module = parsed.errors.length === 0 ? { file, body: parsed.program.body } : null;
    }
    this.modules.set(file, module);
    return module;
  }

  /** Every declaration of `name` visible in `module` (interfaces merge), or null when it is unread. */
  find(module: TypeModule, name: string, depth = 0): Declared[] | null {
    if (depth > RESOLUTION_DEPTH) return null;
    const local = this.declaredIn(module, name);
    if (local.length > 0) return local;
    for (const statement of module.body) {
      if (!isNode(statement) || statement.type !== 'ImportDeclaration') continue;
      for (const specifier of Array.isArray(statement.specifiers)
        ? statement.specifiers
        : []) {
        if (!isNode(specifier) || specifier.type !== 'ImportSpecifier') continue;
        if (nameOf(specifier.local) !== name) continue;
        const imported = nameOf(specifier.imported);
        const target = this.imported(module, sourceOf(statement));
        return imported && target ? this.exported(target, imported, depth + 1) : null;
      }
    }
    return null;
  }

  private declaredIn(module: TypeModule, name: string): Declared[] {
    const found: Declared[] = [];
    for (const statement of module.body) {
      const declaration =
        isNode(statement) && statement.type === 'ExportNamedDeclaration'
          ? statement.declaration
          : statement;
      if (
        isNode(declaration) &&
        (declaration.type === 'TSInterfaceDeclaration' ||
          declaration.type === 'TSTypeAliasDeclaration') &&
        nameOf(declaration.id) === name
      )
        found.push({ node: declaration, module });
    }
    return found;
  }

  private exported(module: TypeModule, name: string, depth: number): Declared[] | null {
    if (depth > RESOLUTION_DEPTH) return null;
    for (const statement of module.body) {
      if (!isNode(statement) || statement.type !== 'ExportNamedDeclaration') continue;
      if (isNode(statement.declaration)) continue;
      for (const specifier of Array.isArray(statement.specifiers)
        ? statement.specifiers
        : []) {
        if (!isNode(specifier) || nameOf(specifier.exported) !== name) continue;
        const local = nameOf(specifier.local);
        if (local === null) return null;
        const from = sourceOf(statement);
        if (from === null) return this.find(module, local, depth + 1);
        const target = this.imported(module, from);
        return target ? this.exported(target, local, depth + 1) : null;
      }
    }
    const declared = this.declaredIn(module, name);
    if (declared.length > 0) return declared;
    for (const statement of module.body) {
      if (!isNode(statement) || statement.type !== 'ExportAllDeclaration') continue;
      if (statement.exported) continue;
      const target = this.imported(module, sourceOf(statement));
      const found = target ? this.exported(target, name, depth + 1) : null;
      if (found) return found;
    }
    return null;
  }

  private imported(module: TypeModule, specifier: string | null): TypeModule | null {
    if (specifier === null) return null;
    this.asked += 1;
    if (!/^\.\.?\//.test(specifier)) return this.workspacePackage(module, specifier);
    const base = resolve(dirname(module.file), specifier);
    const stem = base.replace(/\.[cm]?js$/, '');
    const candidates = [
      ...(MODULE_EXTENSION.test(base) && !/\.[cm]?js$/.test(base) ? [base] : []),
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.d.ts`,
      resolve(base, 'index.ts'),
    ];
    const file = candidates.find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    );
    return file ? this.module(file) : null;
  }

  /**
   * A package of the same workspace, read from its own TypeScript source: the specifier resolves,
   * through the package's link, to a `.ts` file outside every `node_modules`. A package installed
   * from a registry stays unread: its types are compiled declarations of somebody else's code.
   */
  private workspacePackage(module: TypeModule, specifier: string): TypeModule | null {
    let resolved: string;
    try {
      resolved = realpathSync(Bun.resolveSync(specifier, dirname(module.file)));
    } catch {
      // tolerates: a specifier that does not resolve from here names no file the scan could read.
      return null;
    }
    if (resolved.split(sep).includes('node_modules')) return null;
    if (!/\.tsx?$/.test(resolved) || /\.d\.ts$/.test(resolved)) return null;
    return this.module(resolved);
  }
}

/**
 * What a declared type says about its empty default: the default is a whole value of it, the type
 * requires something the empty value lacks, or the scan cannot read the type (a schema's inferred
 * type, a package outside the workspace, a form it does not follow). Unread is not a finding: the
 * scan does not know, and saying so is a different sentence from naming a hidden field.
 */
type EmptyDefaultJudgement = 'whole' | 'partial' | 'unread';

/** Every part must be whole: one required member decides, and an unread part leaves it unknown. */
function allOf(parts: readonly EmptyDefaultJudgement[]): EmptyDefaultJudgement {
  if (parts.includes('partial')) return 'partial';
  return parts.includes('unread') ? 'unread' : 'whole';
}

/** One part is enough: a union accepts the empty value when any of its members does. */
function anyOf(parts: readonly EmptyDefaultJudgement[]): EmptyDefaultJudgement {
  if (parts.includes('whole')) return 'whole';
  return parts.includes('unread') ? 'unread' : 'partial';
}

function membersAreOptional(members: unknown): EmptyDefaultJudgement {
  if (!Array.isArray(members)) return 'unread';
  return members.every(
    (member) =>
      isNode(member) && (member.type === 'TSIndexSignature' || member.optional === true),
  )
    ? 'whole'
    : 'partial';
}

function typeArguments(node: AstNode): readonly unknown[] {
  const params = isNode(node.typeArguments) ? node.typeArguments.params : null;
  return Array.isArray(params) ? params : [];
}

function singleTypeArgument(node: AstNode): unknown {
  const params = typeArguments(node);
  return params.length === 1 ? params[0] : undefined;
}

const INDEX_KEYWORDS = new Set(['TSStringKeyword', 'TSNumberKeyword', 'TSSymbolKeyword']);
/** Utility types that always make an object: `[]` is never a value of one. */
const OBJECT_UTILITIES = new Set([
  'Record',
  'Partial',
  'Required',
  'Readonly',
  'Pick',
  'Omit',
]);

/**
 * `Record<K, V>` holds no key it must have when `K` is an index (`string`, `number`, `symbol`,
 * `PropertyKey`); a union of literal keys requires each of them.
 */
function recordKeyIsIndex(key: unknown): EmptyDefaultJudgement {
  if (!isNode(key)) return 'unread';
  if (INDEX_KEYWORDS.has(key.type)) return 'whole';
  if (key.type === 'TSTypeReference' && nameOf(key.typeName) === 'PropertyKey')
    return 'whole';
  if (key.type === 'TSUnionType' && Array.isArray(key.types))
    return allOf(key.types.map(recordKeyIsIndex));
  if (key.type === 'TSLiteralType') return 'partial';
  return 'unread';
}

/** The declared type of member `key` of a named object type or literal, for `Type['key']`. */
function memberType(
  type: unknown,
  key: string,
  module: TypeModule,
  types: TypeDeclarations,
): { type: unknown; module: TypeModule } | null {
  if (!isNode(type)) return null;
  const members = (owner: unknown, at: TypeModule) => {
    if (!Array.isArray(owner)) return null;
    for (const member of owner) {
      if (!isNode(member) || member.type !== 'TSPropertySignature') continue;
      const name =
        nameOf(member.key) ??
        (isNode(member.key) && typeof member.key.value === 'string'
          ? member.key.value
          : null);
      if (name === key) return { type: member.typeAnnotation, module: at };
    }
    return null;
  };
  if (type.type === 'TSTypeLiteral') return members(type.members, module);
  if (type.type !== 'TSTypeReference') return null;
  const name = nameOf(type.typeName);
  const declared = name === null ? null : types.find(module, name);
  const only = declared?.length === 1 ? declared[0] : undefined;
  if (!only) return null;
  const { node, module: owner } = only;
  if (node.type === 'TSTypeAliasDeclaration')
    return memberType(node.typeAnnotation, key, owner, types);
  return members(isNode(node.body) ? node.body.body : null, owner);
}

function indexedAccess(
  type: AstNode,
  module: TypeModule,
  types: TypeDeclarations,
  judge: (type: unknown, module: TypeModule) => EmptyDefaultJudgement,
): EmptyDefaultJudgement {
  const index = type.indexType;
  const key =
    isNode(index) &&
    index.type === 'TSLiteralType' &&
    isNode(index.literal) &&
    typeof index.literal.value === 'string'
      ? index.literal.value
      : null;
  const member = key === null ? null : memberType(type.objectType, key, module, types);
  return member ? judge(member.type, member.module) : 'unread';
}

/**
 * Whether `{}` is a whole value of a named type: every declaration of it is an interface whose
 * members and bases are all optional, or an alias of a type that is.
 */
function namedObject(
  name: string,
  module: TypeModule,
  types: TypeDeclarations,
  seen: Set<string>,
): EmptyDefaultJudgement {
  const key = `${module.file}#${name}`;
  if (seen.has(key)) return 'unread';
  seen.add(key);
  const declared = types.find(module, name);
  if (!declared) return 'unread';
  return allOf(
    declared.map(({ node, module: owner }) => {
      if (node.type === 'TSTypeAliasDeclaration')
        return objectJudgement(node.typeAnnotation, owner, types, seen);
      const body = isNode(node.body) ? node.body.body : null;
      const bases = Array.isArray(node.extends) ? node.extends : [];
      return allOf([
        membersAreOptional(body),
        ...bases.map((base): EmptyDefaultJudgement => {
          if (!isNode(base)) return 'unread';
          return referenceObject(nameOf(base.expression), base, owner, types, seen);
        }),
      ]);
    }),
  );
}

function referenceObject(
  name: string | null,
  reference: AstNode,
  module: TypeModule,
  types: TypeDeclarations,
  seen: Set<string>,
): EmptyDefaultJudgement {
  if (name === 'Partial') return 'whole';
  if (name === 'Readonly')
    return objectJudgement(singleTypeArgument(reference), module, types, seen);
  if (name === 'Record') return recordKeyIsIndex(typeArguments(reference)[0]);
  return name === null ? 'unread' : namedObject(name, module, types, seen);
}

function objectJudgement(
  type: unknown,
  module: TypeModule,
  types: TypeDeclarations,
  seen: Set<string>,
): EmptyDefaultJudgement {
  if (!isNode(type)) return 'unread';
  if (type.type === 'TSTypeAnnotation')
    return objectJudgement(type.typeAnnotation, module, types, seen);
  if (type.type === 'TSTypeLiteral') return membersAreOptional(type.members);
  if (type.type === 'TSObjectKeyword') return 'whole';
  if (type.type === 'TSIntersectionType' && Array.isArray(type.types))
    return allOf(type.types.map((part) => objectJudgement(part, module, types, seen)));
  if (type.type === 'TSUnionType' && Array.isArray(type.types))
    return anyOf(type.types.map((part) => objectJudgement(part, module, types, seen)));
  if (type.type === 'TSIndexedAccessType')
    return indexedAccess(type, module, types, (member, at) =>
      objectJudgement(member, at, types, seen),
    );
  if (type.type !== 'TSTypeReference') return 'unread';
  return referenceObject(nameOf(type.typeName), type, module, types, seen);
}

function arrayJudgement(
  type: unknown,
  module: TypeModule,
  types: TypeDeclarations,
  seen: Set<string>,
): EmptyDefaultJudgement {
  if (!isNode(type)) return 'unread';
  if (type.type === 'TSTypeAnnotation')
    return arrayJudgement(type.typeAnnotation, module, types, seen);
  if (type.type === 'TSArrayType') return 'whole';
  if (type.type === 'TSTupleType')
    return Array.isArray(type.elementTypes) &&
      type.elementTypes.every(
        (element) => isNode(element) && element.type === 'TSOptionalType',
      )
      ? 'whole'
      : 'partial';
  if (type.type === 'TSTypeOperator' && type.operator === 'readonly')
    return arrayJudgement(type.typeAnnotation, module, types, seen);
  if (type.type === 'TSUnionType' && Array.isArray(type.types))
    return anyOf(type.types.map((part) => arrayJudgement(part, module, types, seen)));
  if (type.type === 'TSIndexedAccessType')
    return indexedAccess(type, module, types, (member, at) =>
      arrayJudgement(member, at, types, seen),
    );
  if (type.type !== 'TSTypeReference') return 'unread';
  const name = nameOf(type.typeName);
  if (name === 'Array' || name === 'ReadonlyArray') return 'whole';
  if (name === null) return 'unread';
  if (OBJECT_UTILITIES.has(name)) return 'partial';
  const key = `${module.file}#${name}`;
  if (seen.has(key)) return 'unread';
  seen.add(key);
  const declared = types.find(module, name);
  if (!declared) return 'unread';
  return allOf(
    declared.map(({ node, module: owner }) =>
      node.type === 'TSTypeAliasDeclaration'
        ? arrayJudgement(node.typeAnnotation, owner, types, seen)
        : 'partial',
    ),
  );
}

/**
 * What the declared type says of the empty default. An object type takes `{}` whole when none of
 * its members is required: `Partial<…>`, `Record` over an index, a literal of optional members, or a
 * named type, read through its declaration in the file, a relative module or a workspace package,
 * whose members and bases are all optional (a consumer heard forty-seven such filters and injection
 * points on every gate, none hiding a required field). An array type always takes `[]`: it cannot
 * require an element (twenty-six of twenty-six named lists in that consumer meant «none»).
 */
export function judgeEmptyDefault(
  type: unknown,
  empty: 'object' | 'array',
  module: TypeModule,
  types: TypeDeclarations,
): EmptyDefaultJudgement {
  return empty === 'object'
    ? objectJudgement(type, module, types, new Set())
    : arrayJudgement(type, module, types, new Set());
}
