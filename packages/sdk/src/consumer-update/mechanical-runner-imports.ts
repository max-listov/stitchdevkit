import path from 'node:path';
import { matchingCloseIndex, type TsToken } from './mechanical-ast-helpers.ts';

export type RunnerClassification =
  | { kind: 'boilerplate' }
  | { kind: 'custom'; reason: string }
  | { kind: 'invalid'; reason: string };

export interface RunnerImportState {
  pathBinding: string | null;
  resolveBinding: string | null;
  runnerFnBinding: string | null;
  declarationBindings: Set<string>;
}

interface ParsedNamedImport {
  readonly imported: string;
  readonly local: string;
  readonly typeOnly: boolean;
}

function parseNamedSpecifiers(
  tokens: readonly TsToken[],
  openBrace: number,
  closeBrace: number,
): ParsedNamedImport[] | null {
  const list: ParsedNamedImport[] = [];
  let i = openBrace + 1;
  while (i < closeBrace) {
    const tok = tokens[i];
    if (!tok) return null;
    if (tok.kind === 'punct' && tok.text === ',') {
      i += 1;
      continue;
    }
    let typeOnly = false;
    if (tok.kind === 'ident' && tok.text === 'type') {
      const next = tokens[i + 1];
      if (next?.kind === 'ident' && next.text !== 'as') {
        typeOnly = true;
        i += 1;
      }
    }
    const importedTok = tokens[i];
    if (importedTok?.kind !== 'ident') return null;
    let local = importedTok.text;
    i += 1;
    if (tokens[i]?.kind === 'ident' && tokens[i]?.text === 'as') {
      const aliasTok = tokens[i + 1];
      if (aliasTok?.kind !== 'ident') return null;
      local = aliasTok.text;
      i += 2;
    }
    list.push({ imported: importedTok.text, local, typeOnly });
    if (tokens[i]?.kind === 'punct' && tokens[i]?.text === ',') i += 1;
  }
  return list;
}

/** Validate and record one top-level `import` statement inside a boilerplate release runner. */
export function consumeRunnerImportStatement(
  tokens: readonly TsToken[],
  start: number,
  allowedDeclarations: ReadonlySet<string>,
  state: RunnerImportState,
): { nextIndex: number; refusal?: RunnerClassification } {
  let i = start + 1;
  let statementTypeOnly = false;
  if (tokens[i]?.kind === 'ident' && tokens[i]?.text === 'type') {
    statementTypeOnly = true;
    i += 1;
  }

  let defaultBinding: string | null = null;
  let namespaceBinding: string | null = null;
  let namedBindings: ParsedNamedImport[] = [];

  if (tokens[i]?.kind === 'string') {
    return {
      nextIndex: i + 1,
      refusal: { kind: 'custom', reason: 'contains side-effect import' },
    };
  }

  if (tokens[i]?.kind === 'ident') {
    defaultBinding = tokens[i]?.text ?? null;
    i += 1;
    if (tokens[i]?.kind === 'punct' && tokens[i]?.text === ',') i += 1;
  }
  if (tokens[i]?.kind === 'punct' && tokens[i]?.text === '*') {
    if (tokens[i + 1]?.kind !== 'ident' || tokens[i + 1]?.text !== 'as') {
      return {
        nextIndex: i + 1,
        refusal: { kind: 'custom', reason: 'malformed namespace import' },
      };
    }
    namespaceBinding = tokens[i + 2]?.text ?? null;
    i += 3;
  } else if (tokens[i]?.kind === 'punct' && tokens[i]?.text === '{') {
    const close = matchingCloseIndex(tokens, i);
    if (close === -1) {
      return {
        nextIndex: tokens.length,
        refusal: { kind: 'custom', reason: 'unclosed import specifiers' },
      };
    }
    const parsed = parseNamedSpecifiers(tokens, i, close);
    if (parsed === null) {
      return {
        nextIndex: close + 1,
        refusal: { kind: 'custom', reason: 'unrecognized import specifier' },
      };
    }
    namedBindings = parsed;
    i = close + 1;
  }

  if (tokens[i]?.kind !== 'ident' || tokens[i]?.text !== 'from') {
    return {
      nextIndex: i + 1,
      refusal: { kind: 'custom', reason: 'unrecognized import clause' },
    };
  }
  const sourceTok = tokens[i + 1];
  if (sourceTok?.kind !== 'string' || sourceTok.value === undefined) {
    return {
      nextIndex: i + 2,
      refusal: { kind: 'custom', reason: 'unrecognized import source' },
    };
  }
  let nextIndex = i + 2;
  if (tokens[nextIndex]?.kind === 'punct' && tokens[nextIndex]?.text === ';') {
    nextIndex += 1;
  }
  if (statementTypeOnly) return { nextIndex };

  const spec = sourceTok.value;
  if (spec === 'node:path' || spec === 'path') {
    if (defaultBinding !== null) state.pathBinding = defaultBinding;
    if (namespaceBinding !== null) state.pathBinding = namespaceBinding;
    for (const item of namedBindings) {
      if (item.typeOnly) continue;
      if (item.imported === 'resolve') state.resolveBinding = item.local;
      else {
        return {
          nextIndex,
          refusal: {
            kind: 'custom',
            reason: `imports non-standard path member from ${spec}`,
          },
        };
      }
    }
    return { nextIndex };
  }

  if (spec === 'stitchdevkit/release') {
    if (defaultBinding !== null || namespaceBinding !== null) {
      return {
        nextIndex,
        refusal: {
          kind: 'custom',
          reason: 'imports non-standard stitchdevkit/release binding',
        },
      };
    }
    for (const item of namedBindings) {
      if (item.typeOnly) continue;
      if (item.imported === 'runReleaseProjectCommand') {
        state.runnerFnBinding = item.local;
      } else {
        return {
          nextIndex,
          refusal: {
            kind: 'custom',
            reason: `imports additional stitchdevkit/release symbol ${item.imported}`,
          },
        };
      }
    }
    return { nextIndex };
  }

  if (spec.startsWith('./') && !spec.slice(2).includes('/')) {
    const base = path.posix.basename(spec);
    if (!matchesAllowedDeclaration(base, allowedDeclarations)) {
      return {
        nextIndex,
        refusal: {
          kind: 'custom',
          reason: `imports non-declaration local module ${spec}`,
        },
      };
    }
    if (defaultBinding !== null) state.declarationBindings.add(defaultBinding);
    if (namespaceBinding !== null) state.declarationBindings.add(namespaceBinding);
    for (const item of namedBindings) {
      if (!item.typeOnly) state.declarationBindings.add(item.local);
    }
    return { nextIndex };
  }

  return {
    nextIndex,
    refusal: { kind: 'custom', reason: `imports additional module ${spec}` },
  };
}

function matchesAllowedDeclaration(
  base: string,
  allowedDeclarations: ReadonlySet<string>,
): boolean {
  if (allowedDeclarations.has(base)) return true;
  const stem = base.replace(/\.(?:[cm]?ts|[cm]?js)$/u, '');
  for (const allowed of allowedDeclarations) {
    if (allowed.replace(/\.(?:[cm]?ts|[cm]?js)$/u, '') === stem) {
      return true;
    }
  }
  return false;
}
