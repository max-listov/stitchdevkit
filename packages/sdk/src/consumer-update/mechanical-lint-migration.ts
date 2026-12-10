import {
  isValidTypeScriptSource,
  matchingCloseIndex,
  type ObjectPropertySpan,
  parseArrayElements,
  parseObjectProperties,
  type TsToken,
  tokenizeTypeScript,
} from './mechanical-ast-helpers.ts';

const PACKAGE_SCRIPT_PATTERN = /^[a-zA-Z0-9:_-]+$/;

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let next = source;
  for (const edit of sorted) {
    next = `${next.slice(0, edit.start)}${edit.replacement}${next.slice(edit.end)}`;
  }
  return next;
}

function lineIndentAt(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  const prefix = source.slice(lineStart, offset);
  const match = /^([ \t]*)/.exec(prefix);
  return match?.[1] ?? '';
}

function removePropertyEdit(
  source: string,
  props: readonly ObjectPropertySpan[],
  target: ObjectPropertySpan,
): TextEdit | null {
  const index = props.indexOf(target);
  if (index === -1) return null;

  const lineStart = source.lastIndexOf('\n', target.charStart - 1) + 1;
  const beforeOnLine = source.slice(lineStart, target.charStart);
  const after = source.slice(target.charEnd);
  const trailingLine = /^[ \t]*,?[ \t]*(?:\r?\n)/.exec(after);
  if (/^[ \t]*$/.test(beforeOnLine) && trailingLine !== null) {
    return {
      start: lineStart,
      end: target.charEnd + trailingLine[0].length,
      replacement: '',
    };
  }
  const trailingComma = /^[ \t]*,[ \t]*/.exec(after);
  if (trailingComma !== null) {
    return {
      start: target.charStart,
      end: target.charEnd + trailingComma[0].length,
      replacement: '',
    };
  }
  const prev = index > 0 ? props[index - 1] : undefined;
  if (prev !== undefined) {
    const between = source.slice(prev.charEnd, target.charStart);
    const commaPos = between.indexOf(',');
    if (commaPos !== -1) {
      return {
        start: prev.charEnd + commaPos,
        end: target.charEnd,
        replacement: '',
      };
    }
  }
  return { start: target.charStart, end: target.charEnd, replacement: '' };
}

function singleStringValue(
  tokens: readonly TsToken[],
  start: number,
  end: number,
): string | null {
  if (end - start !== 1) return null;
  const tok = tokens[start];
  return tok?.kind === 'string' && tok.value !== undefined ? tok.value : null;
}

function universalGatesContainsLint(
  tokens: readonly TsToken[],
  openBracket: number,
  lintScript: string,
): boolean {
  const elements = parseArrayElements(tokens, openBracket);
  if (elements === null) return false;
  for (const elem of elements) {
    const first = tokens[elem.tokenStart];
    if (first?.kind !== 'punct' || first.text !== '{') continue;
    const props = parseObjectProperties(tokens, elem.tokenStart);
    if (props === null) continue;
    for (const prop of props) {
      const value = singleStringValue(tokens, prop.valueTokenStart, prop.valueTokenEnd);
      if (prop.key === 'id' && value === 'lint') return true;
      if (prop.key === 'script' && value === lintScript) return true;
    }
  }
  return false;
}

function insertUniversalGateEdit(
  source: string,
  tokens: readonly TsToken[],
  appProps: readonly ObjectPropertySpan[],
  scriptsProp: ObjectPropertySpan,
  lintScript: string,
): { edit: TextEdit | null; warning?: string } {
  const entry = `{ id: 'lint', script: ${JSON.stringify(lintScript)} }`;
  const existing = appProps.find((prop) => prop.key === 'universalGates');
  if (existing !== undefined) {
    const openTok = tokens[existing.valueTokenStart];
    const closeBracketIndex =
      openTok?.kind === 'punct' && openTok.text === '['
        ? matchingCloseIndex(tokens, existing.valueTokenStart)
        : -1;
    if (closeBracketIndex === -1 || closeBracketIndex !== existing.valueTokenEnd - 1) {
      return {
        edit: null,
        warning:
          'application.universalGates is not a static array literal; migrate application.scripts.lint manually',
      };
    }
    if (universalGatesContainsLint(tokens, existing.valueTokenStart, lintScript)) {
      return { edit: null };
    }
    const elements = parseArrayElements(tokens, existing.valueTokenStart);
    const closeTok = tokens[closeBracketIndex];
    if (elements === null || openTok === undefined || closeTok === undefined) {
      return { edit: null };
    }
    const multiline = source.slice(openTok.start, closeTok.end).includes('\n');
    if (elements.length === 0) {
      return {
        edit: {
          start: openTok.end,
          end: closeTok.start,
          replacement: entry,
        },
      };
    }
    const last = elements[elements.length - 1];
    if (!last) return { edit: null };
    const hasTrailingComma = source.slice(last.charEnd, closeTok.start).includes(',');
    if (multiline) {
      const elemIndent = lineIndentAt(source, last.charStart);
      return {
        edit: {
          start: last.charEnd,
          end: last.charEnd,
          replacement: `${hasTrailingComma ? '' : ','}\n${elemIndent}${entry},`,
        },
      };
    }
    return {
      edit: {
        start: last.charEnd,
        end: last.charEnd,
        replacement: `${hasTrailingComma ? ' ' : ', '}${entry}`,
      },
    };
  }

  const commaMatch = /^[ \t]*,/.exec(source.slice(scriptsProp.charEnd));
  const insertAt = scriptsProp.charEnd + (commaMatch ? commaMatch[0].length : 0);
  const indent = lineIndentAt(source, scriptsProp.charStart);
  return {
    edit: {
      start: insertAt,
      end: insertAt,
      replacement: `${commaMatch ? '' : ','}\n${indent}universalGates: [${entry}],`,
    },
  };
}

export type LintMigrationOutcome =
  | { status: 'unchanged'; detail: string }
  | { status: 'changed'; nextSource: string; script: string; detail: string }
  | { status: 'warning'; detail: string };

/**
 * Safely migrate legacy `application.scripts.lint` inside `defineManagedApplicationRelease(...)`
 * to `application.universalGates: [{ id: 'lint', script: ... }]` using Bun's built-in TS syntax
 * validator and token structure parsing (no native addons required).
 */
export function migrateLintScriptToUniversalGatesSource(
  source: string,
  filePath: string,
): LintMigrationOutcome {
  if (!isValidTypeScriptSource(source)) {
    return {
      status: 'warning',
      detail: `skipped scripts.lint migration: ${filePath} has TypeScript syntax errors`,
    };
  }
  const tokens = tokenizeTypeScript(source);
  const edits: TextEdit[] = [];
  let migratedScript: string | null = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok?.kind !== 'ident' || tok.text !== 'defineManagedApplicationRelease') continue;
    const openParen = tokens[i + 1];
    const openObj = tokens[i + 2];
    if (
      openParen?.kind !== 'punct' ||
      openParen.text !== '(' ||
      openObj?.kind !== 'punct' ||
      openObj.text !== '{'
    ) {
      continue;
    }
    const rootProps = parseObjectProperties(tokens, i + 2);
    const appProp = rootProps?.find((prop) => prop.key === 'application');
    if (
      !appProp ||
      tokens[appProp.valueTokenStart]?.kind !== 'punct' ||
      tokens[appProp.valueTokenStart]?.text !== '{'
    ) {
      continue;
    }
    const appProps = parseObjectProperties(tokens, appProp.valueTokenStart);
    const scriptsProp = appProps?.find((prop) => prop.key === 'scripts');
    if (
      !appProps ||
      !scriptsProp ||
      tokens[scriptsProp.valueTokenStart]?.kind !== 'punct' ||
      tokens[scriptsProp.valueTokenStart]?.text !== '{'
    ) {
      continue;
    }
    const scriptProps = parseObjectProperties(tokens, scriptsProp.valueTokenStart);
    const lintProp = scriptProps?.find((prop) => prop.key === 'lint');
    if (!scriptProps || !lintProp) continue;

    const lintScript = singleStringValue(
      tokens,
      lintProp.valueTokenStart,
      lintProp.valueTokenEnd,
    );
    if (lintScript === null || !PACKAGE_SCRIPT_PATTERN.test(lintScript)) {
      return {
        status: 'warning',
        detail:
          'application.scripts.lint is not a static script name; migrate manually to application.universalGates',
      };
    }
    const removeEdit = removePropertyEdit(source, scriptProps, lintProp);
    if (removeEdit === null) {
      return {
        status: 'warning',
        detail: 'unable to compute safe AST edit for application.scripts.lint',
      };
    }
    const insertResult = insertUniversalGateEdit(
      source,
      tokens,
      appProps,
      scriptsProp,
      lintScript,
    );
    if (insertResult.warning !== undefined) {
      return { status: 'warning', detail: insertResult.warning };
    }
    edits.push(removeEdit);
    if (insertResult.edit !== null) edits.push(insertResult.edit);
    migratedScript = lintScript;
  }

  if (edits.length === 0 || migratedScript === null) {
    return { status: 'unchanged', detail: 'no legacy application.scripts.lint present' };
  }
  const nextSource = applyTextEdits(source, edits);
  if (!isValidTypeScriptSource(nextSource)) {
    return {
      status: 'warning',
      detail:
        'aborted scripts.lint migration because rewritten source did not parse cleanly',
    };
  }
  return {
    status: 'changed',
    nextSource,
    script: migratedScript,
    detail: `moved application.scripts.lint ("${migratedScript}") to application.universalGates`,
  };
}

/** Inspect whether a release declaration exports `releaseDeployConfig` (or fails to parse). */
export function inspectDeclarationDeployConfigExport(
  source: string,
  _filePath: string,
): 'yes' | 'no' | 'invalid' {
  if (!isValidTypeScriptSource(source)) return 'invalid';
  const tokens = tokenizeTypeScript(source);
  let depth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.kind === 'punct') {
      if (tok.text === '{' || tok.text === '[' || tok.text === '(') depth += 1;
      else if (tok.text === '}' || tok.text === ']' || tok.text === ')') {
        depth = Math.max(0, depth - 1);
      }
      continue;
    }
    if (depth !== 0 || tok.kind !== 'ident' || tok.text !== 'export') continue;
    const next = tokens[i + 1];
    if (
      next?.kind === 'ident' &&
      (next.text === 'const' || next.text === 'let' || next.text === 'var')
    ) {
      const nameTok = tokens[i + 2];
      if (nameTok?.kind === 'ident' && nameTok.text === 'releaseDeployConfig') {
        return 'yes';
      }
      continue;
    }
    if (next?.kind === 'punct' && next.text === '{') {
      const close = matchingCloseIndex(tokens, i + 1);
      if (close === -1) continue;
      for (let j = i + 2; j < close; j += 1) {
        const inner = tokens[j];
        if (inner?.kind !== 'ident') continue;
        if (inner.text === 'as') {
          const alias = tokens[j + 1];
          if (alias?.kind === 'ident' && alias.text === 'releaseDeployConfig') {
            return 'yes';
          }
          j += 1;
          continue;
        }
        const after = tokens[j + 1];
        if (
          inner.text === 'releaseDeployConfig' &&
          (after?.kind !== 'ident' || after.text !== 'as')
        ) {
          return 'yes';
        }
      }
    }
  }
  return 'no';
}
