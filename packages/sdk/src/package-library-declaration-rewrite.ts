import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseSync } from 'oxc-parser';
import { moduleSpecifiers } from './module-specifiers.ts';
import { forEachLibraryFile } from './package-library-files.ts';

interface AstNode {
  type: string;
  start?: number;
  end?: number;
  [key: string]: unknown;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

interface ReexportTarget {
  readonly file: string;
  readonly name: string;
}

interface DeclarationExports {
  readonly localExports: ReadonlySet<string>;
  readonly namedReexports: ReadonlyMap<string, ReexportTarget>;
  readonly starReexports: readonly string[];
}

const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function literalSpecifier(
  node: unknown,
): { value: string; start: number; end: number } | null {
  if (!isNode(node)) return null;
  if (node.type !== 'Literal' && node.type !== 'StringLiteral') return null;
  const value = Reflect.get(node, 'value');
  if (typeof value !== 'string') return null;
  if (typeof node.start !== 'number' || typeof node.end !== 'number') return null;
  return { value, start: node.start, end: node.end };
}

function identifierOrLiteralName(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === 'Identifier') {
    const name = Reflect.get(node, 'name');
    return typeof name === 'string' ? name : null;
  }
  if (node.type === 'Literal' || node.type === 'StringLiteral') {
    const value = Reflect.get(node, 'value');
    return typeof value === 'string' ? value : null;
  }
  return null;
}

function isDeclarationFile(file: string): boolean {
  return file.endsWith('.d.ts') || file.endsWith('.d.mts') || file.endsWith('.d.cts');
}

function rewrittenDeclarationSpecifier(specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  if (isDeclarationFile(specifier)) return null;
  if (specifier.endsWith('.ts')) return `${specifier.slice(0, -3)}.js`;
  if (specifier.endsWith('.mts')) return `${specifier.slice(0, -4)}.mjs`;
  if (specifier.endsWith('.cts')) return `${specifier.slice(0, -4)}.cjs`;
  return null;
}

function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return source;
  const ordered = [...edits].sort((left, right) => right.start - left.start);
  let rewritten = source;
  let lastStart = source.length + 1;
  for (const edit of ordered) {
    if (edit.end > lastStart)
      throw new Error(`Overlapping declaration edits at ${edit.start}..${edit.end}`);
    rewritten = `${rewritten.slice(0, edit.start)}${edit.replacement}${rewritten.slice(edit.end)}`;
    lastStart = edit.start;
  }
  return rewritten;
}

/**
 * Rewrite relative `.ts`/`.mts`/`.cts` module specifiers in emitted `.d.ts` declarations to
 * `.js`/`.mjs`/`.cjs` using the AST spans from `moduleSpecifiers`. Consumers compiling with
 * `skipLibCheck: false` under `Bundler` or `NodeNext` without `allowImportingTsExtensions`
 * resolve `./x.js` to `./x.d.ts` cleanly, while raw `.ts` specifiers trigger TS5097.
 */
function rewriteDeclarationSpecifiers(file: string, source: string): string {
  const edits: TextEdit[] = [];
  for (const edge of moduleSpecifiers(file, source)) {
    const next = rewrittenDeclarationSpecifier(edge.value);
    if (next === null) continue;
    const raw = source.slice(edge.start, edge.end);
    const quote = raw[0];
    if ((quote !== "'" && quote !== '"') || raw.at(-1) !== quote) continue;
    edits.push({
      start: edge.start,
      end: edge.end,
      replacement: `${quote}${next}${quote}`,
    });
  }
  return applyTextEdits(source, edits);
}

function resolveDeclarationFile(
  fromFile: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const dir = path.dirname(fromFile);
  const candidates: string[] = [];
  if (isDeclarationFile(specifier)) {
    candidates.push(path.resolve(dir, specifier));
  } else if (specifier.endsWith('.js')) {
    candidates.push(path.resolve(dir, `${specifier.slice(0, -3)}.d.ts`));
  } else if (specifier.endsWith('.mjs')) {
    candidates.push(path.resolve(dir, `${specifier.slice(0, -4)}.d.mts`));
  } else if (specifier.endsWith('.cjs')) {
    candidates.push(path.resolve(dir, `${specifier.slice(0, -4)}.d.cts`));
  } else {
    candidates.push(
      path.resolve(dir, `${specifier}.d.ts`),
      path.resolve(dir, specifier, 'index.d.ts'),
    );
  }
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

function relativeDeclarationSpecifier(fromFile: string, targetFile: string): string {
  let rel = path.relative(path.dirname(fromFile), targetFile).replaceAll('\\', '/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  if (rel.endsWith('.d.ts')) return `${rel.slice(0, -5)}.js`;
  if (rel.endsWith('.d.mts')) return `${rel.slice(0, -6)}.mjs`;
  if (rel.endsWith('.d.cts')) return `${rel.slice(0, -6)}.cjs`;
  return rel;
}

function collectDeclaredNames(declaration: unknown, target: Set<string>): void {
  if (!isNode(declaration)) return;
  if (declaration.type === 'VariableDeclaration') {
    const declarators = Reflect.get(declaration, 'declarations');
    if (Array.isArray(declarators)) {
      for (const declarator of declarators) {
        if (!isNode(declarator)) continue;
        const name = identifierOrLiteralName(Reflect.get(declarator, 'id'));
        if (name !== null) target.add(name);
      }
    }
    return;
  }
  const id = Reflect.get(declaration, 'id');
  const name = identifierOrLiteralName(id);
  if (name !== null) target.add(name);
}

function indexDeclarationExports(
  file: string,
  program: AstNode,
  knownFiles: ReadonlySet<string>,
): DeclarationExports {
  const body = Array.isArray(program.body) ? program.body : [];
  const localDeclarations = new Set<string>();
  const importedBindings = new Map<string, ReexportTarget>();

  for (const stmt of body) {
    if (!isNode(stmt)) continue;
    if (stmt.type === 'ImportDeclaration') {
      const source = literalSpecifier(stmt.source);
      const targetFile = source
        ? resolveDeclarationFile(file, source.value, knownFiles)
        : null;
      if (targetFile === null) continue;
      const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
      for (const spec of specifiers) {
        if (!isNode(spec)) continue;
        if (spec.type === 'ImportSpecifier') {
          const local = identifierOrLiteralName(spec.local);
          const imported = identifierOrLiteralName(spec.imported);
          if (local !== null && imported !== null)
            importedBindings.set(local, { file: targetFile, name: imported });
        } else if (spec.type === 'ImportDefaultSpecifier') {
          const local = identifierOrLiteralName(spec.local);
          if (local !== null)
            importedBindings.set(local, { file: targetFile, name: 'default' });
        }
      }
      continue;
    }
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) collectDeclaredNames(stmt.declaration, localDeclarations);
      continue;
    }
    collectDeclaredNames(stmt, localDeclarations);
  }

  const localExports = new Set<string>();
  const namedReexports = new Map<string, ReexportTarget>();
  const starReexports: string[] = [];

  for (const stmt of body) {
    if (!isNode(stmt)) continue;
    if (stmt.type === 'ExportDefaultDeclaration') {
      localExports.add('default');
      continue;
    }
    if (stmt.type === 'ExportAllDeclaration') {
      const exported = identifierOrLiteralName(stmt.exported);
      if (exported !== null) {
        localExports.add(exported);
        continue;
      }
      const source = literalSpecifier(stmt.source);
      const targetFile = source
        ? resolveDeclarationFile(file, source.value, knownFiles)
        : null;
      if (targetFile !== null) starReexports.push(targetFile);
      continue;
    }
    if (stmt.type !== 'ExportNamedDeclaration') continue;

    const source = literalSpecifier(stmt.source);
    if (source !== null) {
      const targetFile = resolveDeclarationFile(file, source.value, knownFiles);
      const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
      for (const spec of specifiers) {
        if (!isNode(spec)) continue;
        const exported = identifierOrLiteralName(spec.exported);
        const local = identifierOrLiteralName(spec.local);
        if (exported === null || local === null) continue;
        if (targetFile !== null)
          namedReexports.set(exported, { file: targetFile, name: local });
        else localExports.add(exported);
      }
      continue;
    }

    if (stmt.declaration) collectDeclaredNames(stmt.declaration, localExports);
    const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
    for (const spec of specifiers) {
      if (!isNode(spec)) continue;
      const exported = identifierOrLiteralName(spec.exported);
      const local = identifierOrLiteralName(spec.local);
      if (exported === null || local === null) continue;
      const imported = !localDeclarations.has(local)
        ? importedBindings.get(local)
        : undefined;
      if (imported !== undefined) namedReexports.set(exported, imported);
      else localExports.add(exported);
    }
  }

  return { localExports, namedReexports, starReexports };
}

function resolveCanonicalExport(
  file: string,
  name: string,
  exportIndex: ReadonlyMap<string, DeclarationExports>,
  seen: Set<string>,
): ReexportTarget | null {
  const visitKey = `${file}\0${name}`;
  if (seen.has(visitKey)) return null;
  seen.add(visitKey);

  const entry = exportIndex.get(file);
  if (entry === undefined) return null;
  if (entry.localExports.has(name)) return { file, name };

  const direct = entry.namedReexports.get(name);
  if (direct !== undefined) {
    return resolveCanonicalExport(direct.file, direct.name, exportIndex, seen) ?? direct;
  }

  if (entry.starReexports.length > 0) {
    const matches = new Map<string, ReexportTarget>();
    for (const starFile of entry.starReexports) {
      const hit = resolveCanonicalExport(starFile, name, exportIndex, new Set(seen));
      if (hit !== null) matches.set(`${hit.file}\0${hit.name}`, hit);
    }
    if (matches.size === 1) return [...matches.values()][0] ?? null;
  }

  return null;
}

function leftmostQualifierIdentifier(
  qualifier: unknown,
): { name: string; start: number; end: number } | null {
  let cursor = qualifier;
  while (isNode(cursor) && cursor.type === 'TSQualifiedName') {
    cursor = cursor.left;
  }
  if (!isNode(cursor) || cursor.type !== 'Identifier') return null;
  const name = Reflect.get(cursor, 'name');
  if (
    typeof name !== 'string' ||
    typeof cursor.start !== 'number' ||
    typeof cursor.end !== 'number'
  )
    return null;
  return { name, start: cursor.start, end: cursor.end };
}

function collectCanonicalImportTypeEdits(
  file: string,
  source: string,
  node: unknown,
  knownFiles: ReadonlySet<string>,
  exportIndex: ReadonlyMap<string, DeclarationExports>,
  edits: TextEdit[],
): void {
  if (Array.isArray(node)) {
    for (const child of node)
      collectCanonicalImportTypeEdits(
        file,
        source,
        child,
        knownFiles,
        exportIndex,
        edits,
      );
    return;
  }
  if (!isNode(node)) return;

  if (node.type === 'TSImportType') {
    const spec = literalSpecifier(node.source);
    const leftmost = leftmostQualifierIdentifier(node.qualifier);
    if (spec !== null && leftmost !== null) {
      const targetFile = resolveDeclarationFile(file, spec.value, knownFiles);
      if (targetFile !== null) {
        const canonical = resolveCanonicalExport(
          targetFile,
          leftmost.name,
          exportIndex,
          new Set(),
        );
        if (
          canonical !== null &&
          (canonical.file !== targetFile || canonical.name !== leftmost.name) &&
          (canonical.name === leftmost.name || VALID_IDENTIFIER_RE.test(canonical.name))
        ) {
          const nextSpecifier = relativeDeclarationSpecifier(file, canonical.file);
          const raw = source.slice(spec.start, spec.end);
          const quote = raw[0];
          if ((quote === "'" || quote === '"') && raw.at(-1) === quote) {
            if (nextSpecifier !== spec.value) {
              edits.push({
                start: spec.start,
                end: spec.end,
                replacement: `${quote}${nextSpecifier}${quote}`,
              });
            }
            if (canonical.name !== leftmost.name) {
              edits.push({
                start: leftmost.start,
                end: leftmost.end,
                replacement: canonical.name,
              });
            }
          }
        }
      }
    }
  }

  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    collectCanonicalImportTypeEdits(
      file,
      source,
      node[key],
      knownFiles,
      exportIndex,
      edits,
    );
  }
}

/**
 * Post-process emitted `.d.ts` files in two passes:
 * 1. Normalize relative `.ts`/`.mts`/`.cts` module specifiers to `.js`/`.mjs`/`.cjs`.
 * 2. Canonicalize relative `TSImportType` queries (`import("...").Symbol`) that point at
 *    re-export barrels back to the canonical declaration module defining the symbol. Without
 *    this pass, TypeScript picks the shortest path that re-exports a symbol — often a top-level
 *    entrypoint barrel — creating barrel back-edges and pulling unrelated entrypoints into pure
 *    contract `.d.ts` closures.
 */
export async function rewriteEmittedDeclarations(
  declarations: readonly string[],
): Promise<void> {
  const resolvedFiles = declarations.map((file) => path.resolve(file));
  const originals = new Map<string, string>();
  const normalized = new Map<string, string>();

  await forEachLibraryFile(resolvedFiles, async (file) => {
    const source = await readFile(file, 'utf8');
    originals.set(file, source);
    normalized.set(file, rewriteDeclarationSpecifiers(file, source));
  });

  const knownFiles = new Set(resolvedFiles);
  const parsedPrograms = new Map<string, AstNode>();
  const exportIndex = new Map<string, DeclarationExports>();

  for (const file of resolvedFiles) {
    const source = normalized.get(file);
    if (source === undefined) continue;
    const parsed = parseSync(file, source);
    if (parsed.errors.length > 0)
      throw new AggregateError(parsed.errors, `Emitted declaration is invalid: ${file}`);
    if (!isNode(parsed.program)) continue;
    const program = parsed.program;
    parsedPrograms.set(file, program);
    exportIndex.set(file, indexDeclarationExports(file, program, knownFiles));
  }

  const updates: Array<{ file: string; content: string }> = [];
  for (const file of resolvedFiles) {
    const source = normalized.get(file);
    const program = parsedPrograms.get(file);
    if (source === undefined || program === undefined) continue;
    const edits: TextEdit[] = [];
    collectCanonicalImportTypeEdits(
      file,
      source,
      program,
      knownFiles,
      exportIndex,
      edits,
    );
    const finalContent = applyTextEdits(source, edits);
    if (finalContent !== originals.get(file))
      updates.push({ file, content: finalContent });
  }

  await forEachLibraryFile(updates, async ({ file, content }) => {
    await writeFile(file, content);
  });
}
