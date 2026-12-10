import { parseJsonOrNull } from '../json-text.ts';
import {
  isValidTypeScriptSource,
  matchingCloseIndex,
  parseObjectProperties,
  type TsToken,
  tokenizeTypeScript,
} from './mechanical-ast-helpers.ts';
import {
  consumeRunnerImportStatement,
  type RunnerClassification,
  type RunnerImportState,
} from './mechanical-runner-imports.ts';

function isImportMetaDir(tokens: readonly TsToken[], start: number): boolean {
  return (
    tokens[start]?.kind === 'ident' &&
    tokens[start]?.text === 'import' &&
    tokens[start + 1]?.kind === 'punct' &&
    tokens[start + 1]?.text === '.' &&
    tokens[start + 2]?.kind === 'ident' &&
    tokens[start + 2]?.text === 'meta' &&
    tokens[start + 3]?.kind === 'punct' &&
    tokens[start + 3]?.text === '.' &&
    tokens[start + 4]?.kind === 'ident' &&
    tokens[start + 4]?.text === 'dir'
  );
}

function isStandardProjectRootTokens(
  tokens: readonly TsToken[],
  start: number,
  end: number,
  state: RunnerImportState,
  rootBinding: string | null,
): boolean {
  if (end - start === 1) {
    const tok = tokens[start];
    return rootBinding !== null && tok?.kind === 'ident' && tok.text === rootBinding;
  }
  let openParen = -1;
  if (
    state.pathBinding !== null &&
    tokens[start]?.kind === 'ident' &&
    tokens[start]?.text === state.pathBinding &&
    tokens[start + 1]?.kind === 'punct' &&
    tokens[start + 1]?.text === '.' &&
    tokens[start + 2]?.kind === 'ident' &&
    tokens[start + 2]?.text === 'resolve' &&
    tokens[start + 3]?.kind === 'punct' &&
    tokens[start + 3]?.text === '('
  ) {
    openParen = start + 3;
  } else if (
    state.resolveBinding !== null &&
    tokens[start]?.kind === 'ident' &&
    tokens[start]?.text === state.resolveBinding &&
    tokens[start + 1]?.kind === 'punct' &&
    tokens[start + 1]?.text === '('
  ) {
    openParen = start + 1;
  }
  if (openParen === -1) return false;
  const closeParen = matchingCloseIndex(tokens, openParen);
  if (closeParen !== end - 1) return false;
  if (!isImportMetaDir(tokens, openParen + 1)) return false;
  const afterMeta = openParen + 6;
  if (afterMeta === closeParen) return true;
  if (
    tokens[afterMeta]?.kind === 'punct' &&
    tokens[afterMeta]?.text === ',' &&
    tokens[afterMeta + 1]?.kind === 'string'
  ) {
    const tail = afterMeta + 2;
    if (tail === closeParen) return true;
    return (
      tail === closeParen - 1 &&
      tokens[tail]?.kind === 'punct' &&
      tokens[tail]?.text === ','
    );
  }
  return false;
}

function isStandardArgvSliceTokens(
  tokens: readonly TsToken[],
  start: number,
  end: number,
): boolean {
  if (end - start !== 8) return false;
  const root = tokens[start];
  return (
    root?.kind === 'ident' &&
    (root.text === 'Bun' || root.text === 'process') &&
    tokens[start + 1]?.text === '.' &&
    tokens[start + 2]?.kind === 'ident' &&
    tokens[start + 2]?.text === 'argv' &&
    tokens[start + 3]?.text === '.' &&
    tokens[start + 4]?.kind === 'ident' &&
    tokens[start + 4]?.text === 'slice' &&
    tokens[start + 5]?.text === '(' &&
    tokens[start + 6]?.kind === 'number' &&
    tokens[start + 6]?.text === '2' &&
    tokens[start + 7]?.text === ')'
  );
}

function isStandardDeclarationTokens(
  tokens: readonly TsToken[],
  start: number,
  end: number,
  declarationBindings: ReadonlySet<string>,
): boolean {
  if (end - start === 1) {
    const tok = tokens[start];
    return tok?.kind === 'ident' && declarationBindings.has(tok.text);
  }
  if (tokens[start]?.kind !== 'punct' || tokens[start]?.text !== '{') return false;
  const close = matchingCloseIndex(tokens, start);
  if (close !== end - 1) return false;
  const props = parseObjectProperties(tokens, start);
  if (props === null || props.length === 0) return false;
  for (const prop of props) {
    if (
      prop.isSpread ||
      (prop.key !== 'managedApplicationRelease' && prop.key !== 'staticSiteRelease')
    ) {
      return false;
    }
    if (prop.valueTokenEnd - prop.valueTokenStart !== 1) return false;
    const val = tokens[prop.valueTokenStart];
    if (val?.kind !== 'ident' || !declarationBindings.has(val.text)) return false;
  }
  return true;
}

function inspectRunnerCallTokens(
  tokens: readonly TsToken[],
  start: number,
  state: RunnerImportState,
  rootBinding: string | null,
): { nextIndex: number; refusal?: RunnerClassification } {
  let i = start;
  if (
    tokens[i]?.kind === 'ident' &&
    (tokens[i]?.text === 'await' || tokens[i]?.text === 'void')
  ) {
    i += 1;
  }
  if (
    state.runnerFnBinding === null ||
    tokens[i]?.kind !== 'ident' ||
    tokens[i]?.text !== state.runnerFnBinding ||
    tokens[i + 1]?.kind !== 'punct' ||
    tokens[i + 1]?.text !== '('
  ) {
    return {
      nextIndex: i + 1,
      refusal: { kind: 'custom', reason: 'contains custom top-level expression' },
    };
  }
  const closeParen = matchingCloseIndex(tokens, i + 1);
  if (closeParen === -1) {
    return {
      nextIndex: tokens.length,
      refusal: { kind: 'custom', reason: 'unclosed runReleaseProjectCommand call' },
    };
  }
  let nextIndex = closeParen + 1;
  if (tokens[nextIndex]?.kind === 'punct' && tokens[nextIndex]?.text === ';') {
    nextIndex += 1;
  }

  const openObj = i + 2;
  if (tokens[openObj]?.kind !== 'punct' || tokens[openObj]?.text !== '{') {
    return {
      nextIndex,
      refusal: {
        kind: 'custom',
        reason: 'calls runReleaseProjectCommand with custom arguments',
      },
    };
  }
  const closeObj = matchingCloseIndex(tokens, openObj);
  if (
    closeObj === -1 ||
    !(
      closeObj === closeParen - 1 ||
      (closeObj === closeParen - 2 &&
        tokens[closeObj + 1]?.kind === 'punct' &&
        tokens[closeObj + 1]?.text === ',')
    )
  ) {
    return {
      nextIndex,
      refusal: {
        kind: 'custom',
        reason: 'calls runReleaseProjectCommand with custom arguments',
      },
    };
  }

  const props = parseObjectProperties(tokens, openObj);
  if (props === null) {
    return {
      nextIndex,
      refusal: {
        kind: 'custom',
        reason: 'calls runReleaseProjectCommand with custom arguments',
      },
    };
  }
  const seen = new Set<string>();
  for (const prop of props) {
    if (prop.isSpread || prop.key === null) {
      return {
        nextIndex,
        refusal: {
          kind: 'custom',
          reason: 'uses spread or computed property in runReleaseProjectCommand',
        },
      };
    }
    seen.add(prop.key);
    if (prop.key === 'declaration') {
      if (
        !isStandardDeclarationTokens(
          tokens,
          prop.valueTokenStart,
          prop.valueTokenEnd,
          state.declarationBindings,
        )
      ) {
        return {
          nextIndex,
          refusal: { kind: 'custom', reason: 'passes custom declaration expression' },
        };
      }
    } else if (prop.key === 'projectRoot') {
      if (
        !isStandardProjectRootTokens(
          tokens,
          prop.valueTokenStart,
          prop.valueTokenEnd,
          state,
          rootBinding,
        )
      ) {
        return {
          nextIndex,
          refusal: { kind: 'custom', reason: 'passes custom projectRoot expression' },
        };
      }
    } else if (prop.key === 'args') {
      if (!isStandardArgvSliceTokens(tokens, prop.valueTokenStart, prop.valueTokenEnd)) {
        return {
          nextIndex,
          refusal: { kind: 'custom', reason: 'passes custom args expression' },
        };
      }
    } else {
      return {
        nextIndex,
        refusal: {
          kind: 'custom',
          reason: `passes custom option "${prop.key}" to runReleaseProjectCommand`,
        },
      };
    }
  }
  if (!seen.has('declaration') || !seen.has('projectRoot') || !seen.has('args')) {
    return {
      nextIndex,
      refusal: {
        kind: 'custom',
        reason: 'omits standard runReleaseProjectCommand fields',
      },
    };
  }
  return { nextIndex };
}

/**
 * Determine whether `scripts/release/runner.ts` is strictly the standard boilerplate wrapper
 * around `runReleaseProjectCommand` (safe to retire in favor of `devkit-release`) or contains
 * custom code (preserved with a warning). Uses Bun's built-in TS syntax check + token grammar.
 */
export function classifyReleaseRunnerSource(
  source: string,
  _filePath: string,
  expectedDeclarationBasenames: readonly string[],
): RunnerClassification {
  if (!isValidTypeScriptSource(source)) {
    return { kind: 'invalid', reason: 'TypeScript syntax error' };
  }
  const tokens = tokenizeTypeScript(source);
  const allowedDeclarations = new Set(expectedDeclarationBasenames);
  const state: RunnerImportState = {
    pathBinding: null,
    resolveBinding: null,
    runnerFnBinding: null,
    declarationBindings: new Set<string>(),
  };
  let rootBinding: string | null = null;
  let sawRunnerCall = false;
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.kind === 'punct' && tok.text === ';') {
      i += 1;
      continue;
    }
    if (tok.kind === 'ident' && tok.text === 'import') {
      if (sawRunnerCall) {
        return { kind: 'custom', reason: 'contains statements after runner call' };
      }
      const res = consumeRunnerImportStatement(tokens, i, allowedDeclarations, state);
      if (res.refusal !== undefined) return res.refusal;
      i = res.nextIndex;
      continue;
    }
    if (tok.kind === 'ident' && tok.text === 'const' && !sawRunnerCall) {
      const idTok = tokens[i + 1];
      const eqTok = tokens[i + 2];
      if (
        rootBinding !== null ||
        idTok?.kind !== 'ident' ||
        eqTok?.kind !== 'punct' ||
        eqTok.text !== '='
      ) {
        return { kind: 'custom', reason: 'contains custom variable declarations' };
      }
      // Locate end of the single `path.resolve(...)` / `resolve(...)` initializer.
      let initEnd = i + 3;
      while (initEnd < tokens.length) {
        const cur = tokens[initEnd];
        if (!cur) break;
        if (cur.kind === 'punct' && cur.text === '(') {
          const close = matchingCloseIndex(tokens, initEnd);
          if (close === -1) {
            return { kind: 'custom', reason: 'contains custom variable initializer' };
          }
          initEnd = close + 1;
          break;
        }
        initEnd += 1;
      }
      if (!isStandardProjectRootTokens(tokens, i + 3, initEnd, state, null)) {
        return { kind: 'custom', reason: 'contains custom variable initializer' };
      }
      rootBinding = idTok.text;
      i = initEnd;
      if (tokens[i]?.kind === 'punct' && tokens[i]?.text === ';') i += 1;
      continue;
    }
    if (sawRunnerCall) {
      return { kind: 'custom', reason: 'contains extra top-level statements' };
    }
    const callRes = inspectRunnerCallTokens(tokens, i, state, rootBinding);
    if (callRes.refusal !== undefined) return callRes.refusal;
    sawRunnerCall = true;
    i = callRes.nextIndex;
  }

  if (!sawRunnerCall || state.declarationBindings.size === 0) {
    return {
      kind: 'custom',
      reason: 'does not match standard runReleaseProjectCommand wrapper',
    };
  }
  return { kind: 'boilerplate' };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export type RewriteScriptsOutcome =
  | { status: 'unchanged' }
  | { status: 'invalid'; detail: string }
  | { status: 'changed'; nextContent: string; updatedScripts: string[] };

const TOP_LEVEL_DEVKIT_RELEASE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'release',
  'releases',
  'rollback',
  'setup',
  'bind',
  'explain',
  'check',
  'deploy',
  'launch-diff',
  'env',
]);

/** Rewrite root `package.json` script invocations of a retired boilerplate runner to unified `devkit`. */
export function rewritePackageScriptsForDevkitRelease(
  packageJsonRaw: string,
  runnerRelativePath: string,
): RewriteScriptsOutcome {
  const parsed = parseJsonOrNull(packageJsonRaw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'invalid', detail: 'package.json is not a valid JSON object' };
  }
  const scriptsValue = Reflect.get(parsed, 'scripts');
  if (
    typeof scriptsValue !== 'object' ||
    scriptsValue === null ||
    Array.isArray(scriptsValue)
  ) {
    return { status: 'unchanged' };
  }
  const normalizedRunner = runnerRelativePath.replaceAll('\\', '/').replace(/^\.\//u, '');
  const matcher = new RegExp(
    `(^|\\s)bun(?:\\s+--no-env-file)?(?:\\s+run)?\\s+(?:\\.\\/)?${escapeRegExp(normalizedRunner)}(?:(\\s+)([A-Za-z0-9-]+))?(?=\\s|$)`,
    'gu',
  );
  const nextScripts: Record<string, unknown> = Object.fromEntries(
    Object.entries(scriptsValue),
  );
  const updatedScripts: string[] = [];
  for (const [name, value] of Object.entries(nextScripts)) {
    if (typeof value !== 'string') continue;
    const replaced = value.replace(
      matcher,
      (
        _match,
        lead: string,
        space: string | undefined,
        subcommand: string | undefined,
      ) => {
        if (subcommand === undefined) return `${lead}devkit release`;
        if (TOP_LEVEL_DEVKIT_RELEASE_SUBCOMMANDS.has(subcommand)) {
          return `${lead}devkit${space ?? ' '}${subcommand}`;
        }
        return `${lead}devkit release${space ?? ' '}${subcommand}`;
      },
    );
    if (replaced !== value) {
      nextScripts[name] = replaced;
      updatedScripts.push(name);
    }
  }
  if (updatedScripts.length === 0) return { status: 'unchanged' };
  const nextManifest = {
    ...Object.fromEntries(Object.entries(parsed)),
    scripts: nextScripts,
  };
  return {
    status: 'changed',
    nextContent: `${JSON.stringify(nextManifest, null, 2)}\n`,
    updatedScripts,
  };
}
