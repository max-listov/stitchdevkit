import path from 'node:path';

const SHELLS = new Set(['sh', 'bash', 'zsh']);
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const PROJECT_FLAG_VALUE_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
const SHELL_C_FLAG_PATTERN = /^-[A-Za-z]*c[A-Za-z]*$/u;
const COMPLETE_FD_REDIR_PATTERN = /^\d*[<>]&(?:\d+|-)$/u;
const ATTACHED_REDIR_PATTERN = /^(?:\d*(?:>>?|<<?<?|<>)|&>>?)\S+$/u;
const STANDALONE_REDIR_PATTERN = /^(?:\d*(?:>>?|<<?<?|<>|[<>]&)|&>>?)$/u;
const TRAILING_REDIRECTIONS_PATTERN =
  /^(?:\s*(?:\d*[<>]&(?:\d+|-)|(?:\d*(?:>>?|<<?<?|<>)|&>>?)\s*\S+))*\s*$/u;

export type QueueWrapperInfo = {
  wrapperTokens: string[];
  childTokens: string[];
  observeOnly: boolean;
  /** A run of kind `wait`: it takes no place because it does no work. */
  wait: boolean;
  project: string | null;
  compoundShellWithoutPlan: boolean;
};

function isBraceGroupOpen(source: string, index: number): boolean {
  const prev = index > 0 ? source[index - 1] : undefined;
  const next = source[index + 1];
  const validPrev =
    prev === undefined ||
    /\s/u.test(prev) ||
    prev === '&' ||
    prev === '|' ||
    prev === ';' ||
    prev === '(' ||
    prev === '{';
  const validNext = next !== undefined && (/\s/u.test(next) || next === '(');
  return validPrev && validNext;
}

function isBraceGroupClose(source: string, index: number): boolean {
  const prev = index > 0 ? source[index - 1] : undefined;
  return (
    prev !== undefined &&
    (/\s/u.test(prev) ||
      prev === ';' ||
      prev === '&' ||
      prev === '|' ||
      prev === ')' ||
      prev === '}')
  );
}

/** Advances to the closing index of a quoted string or backslash escape; returns -1 otherwise. */
function skipQuotedOrEscaped(source: string, index: number): number {
  const ch = source[index];
  if (ch === '\\') return Math.min(index + 1, source.length - 1);
  if (ch === "'" || ch === '`') {
    const end = source.indexOf(ch, index + 1);
    return end === -1 ? source.length - 1 : end;
  }
  if (ch === '"') {
    for (let i = index + 1; i < source.length; i += 1) {
      if (source[i] === '\\' && i + 1 < source.length) i += 1;
      else if (source[i] === '"') return i;
    }
    return source.length - 1;
  }
  return -1;
}

/** Unwraps an outer `(...)` subshell or `{ ...; }` group (with optional trailing redirections). */
function unwrapGroupedStep(segment: string): string | null {
  const openChar = segment[0];
  if (openChar !== '(' && !(openChar === '{' && isBraceGroupOpen(segment, 0))) {
    return null;
  }
  const closeChar = openChar === '(' ? ')' : '}';
  let depth = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const skipped = skipQuotedOrEscaped(segment, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const ch = segment[i];
    if (ch === openChar && (openChar === '(' || isBraceGroupOpen(segment, i))) {
      depth += 1;
    } else if (ch === closeChar && (closeChar === ')' || isBraceGroupClose(segment, i))) {
      depth -= 1;
      if (depth === 0) {
        return TRAILING_REDIRECTIONS_PATTERN.test(segment.slice(i + 1))
          ? segment.slice(1, i).trim()
          : null;
      }
    }
  }
  return null;
}

/** Splits a shell command into top-level steps on unquoted `&&`, `||`, `;`, `|`, `&`, unwrapping subshells/groups. */
export function splitTopLevelShellSteps(command: string, depth = 0): string[] {
  if (depth > 16) return command.trim() ? [command.trim()] : [];
  const rawSegments: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  const pushSegment = (end: number): void => {
    const trimmed = command.slice(start, end).trim();
    if (trimmed.length > 0) rawSegments.push(trimmed);
  };

  for (let i = 0; i < command.length; i += 1) {
    const skipped = skipQuotedOrEscaped(command, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const ch = command[i];
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === '{' && isBraceGroupOpen(command, i)) {
      braceDepth += 1;
    } else if (ch === '}' && braceDepth > 0 && isBraceGroupClose(command, i)) {
      braceDepth -= 1;
    } else if (parenDepth === 0 && braceDepth === 0) {
      const next = command[i + 1];
      const prev = i > 0 ? command[i - 1] : undefined;
      if (
        (ch === '&' && next === '&') ||
        (ch === '|' && (next === '|' || next === '&'))
      ) {
        pushSegment(i);
        i += 1;
        start = i + 1;
      } else if (
        ch === ';' ||
        ch === '\n' ||
        (ch === '|' && prev !== '>') ||
        (ch === '&' && prev !== '>' && prev !== '<' && next !== '>')
      ) {
        pushSegment(i);
        start = i + 1;
      }
    }
  }
  pushSegment(command.length);

  const steps: string[] = [];
  for (const segment of rawSegments) {
    const unwrapped = unwrapGroupedStep(segment);
    if (unwrapped !== null) steps.push(...splitTopLevelShellSteps(unwrapped, depth + 1));
    else steps.push(segment);
  }
  return steps;
}

/** Tokenizes a single shell step respecting single/double quotes and backslash escapes, dropping redirections. */
export function tokenizeShellStep(step: string): string[] {
  const rawTokens: Array<{ value: string; quoted: boolean }> = [];
  let current = '';
  let hasToken = false;
  let quoted = false;
  let inSingle = false;
  let inDouble = false;

  const flush = (): void => {
    if (!hasToken) return;
    rawTokens.push({ value: current, quoted });
    current = '';
    hasToken = false;
    quoted = false;
  };

  for (let i = 0; i < step.length; i += 1) {
    const ch = step[i];
    if (ch === undefined) break;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < step.length) {
        const escaped = step[i + 1];
        if (
          escaped === '"' ||
          escaped === '\\' ||
          escaped === '$' ||
          escaped === '`' ||
          escaped === '\n'
        ) {
          if (escaped !== '\n') current += escaped;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/u.test(ch)) {
      flush();
      continue;
    }
    hasToken = true;
    if (ch === "'") {
      inSingle = true;
      quoted = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      quoted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < step.length) {
      current += step[i + 1] ?? '';
      quoted = true;
      i += 1;
      continue;
    }
    current += ch;
  }
  flush();

  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const token = rawTokens[i];
    if (!token) continue;
    if (!token.quoted) {
      if (
        COMPLETE_FD_REDIR_PATTERN.test(token.value) ||
        ATTACHED_REDIR_PATTERN.test(token.value)
      ) {
        continue;
      }
      if (STANDALONE_REDIR_PATTERN.test(token.value)) {
        i += 1;
        continue;
      }
    }
    tokens.push(token.value);
  }
  return tokens;
}

/** Strips leading `VAR=val` assignments and `env [flags] [VAR=val]*` prefixes. */
function stripEnvPrefixes(tokens: readonly string[]): string[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) break;
    if (ENV_ASSIGNMENT_PATTERN.test(token)) {
      index += 1;
      continue;
    }
    if (path.basename(token) === 'env') {
      index += 1;
      while (index < tokens.length) {
        const arg = tokens[index];
        if (arg === undefined) break;
        if (arg === '--') {
          index += 1;
          break;
        }
        if (arg === '-u' || arg === '-C' || arg === '--unset' || arg === '--chdir') {
          index += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

/** Strips leading `bunx` flags to expose the invoked tool and its arguments. */
function unwrapBunxTokens(tokens: readonly string[]): string[] {
  let index = 0;
  while (index < tokens.length) {
    const arg = tokens[index];
    if (arg === undefined) break;
    if (arg === '--package' || arg === '-p' || arg === '--cwd') {
      index += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      index += 1;
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

/** Strips `VAR=val`, `env`, `bunx`, and `bun [--no-env-file] [./node_modules/.bin/]` prefixes. */
export function stripLeadingPrefixes(tokens: readonly string[]): string[] {
  const afterEnv = stripEnvPrefixes(tokens);
  const first = afterEnv[0];
  if (first === undefined) return [];
  const base = path.basename(first);
  if (base === 'bunx') {
    return unwrapBunxTokens(afterEnv.slice(1));
  }
  if (base !== 'bun') return afterEnv;

  let lookahead = 1;
  while (lookahead < afterEnv.length) {
    const arg = afterEnv[lookahead];
    if (arg === undefined) break;
    if (arg === '--cwd' || arg === '--env-file' || arg === '--config' || arg === '-c') {
      lookahead += 2;
      continue;
    }
    if (
      arg === '--no-env-file' ||
      arg === '--bun' ||
      arg === '-b' ||
      arg === '--silent' ||
      arg === '-s' ||
      arg === '--smol' ||
      arg === '--prefer-offline' ||
      arg === '--prefer-latest' ||
      arg === '--no-install' ||
      arg.startsWith('--cwd=') ||
      arg.startsWith('--env-file=') ||
      arg.startsWith('--config=')
    ) {
      lookahead += 1;
      continue;
    }
    break;
  }
  const next = afterEnv[lookahead];
  if (next === undefined) return afterEnv;
  if (next === 'x') return unwrapBunxTokens(afterEnv.slice(lookahead + 1));
  const nextBase = path.basename(next);
  if (
    nextBase === 'devkit-run' ||
    nextBase === 'devkit-verify' ||
    nextBase === 'devkit-release' ||
    nextBase === 'devkit' ||
    next.startsWith('./node_modules/.bin/') ||
    next.startsWith('node_modules/.bin/')
  ) {
    return afterEnv.slice(lookahead);
  }
  return ['bun', ...afterEnv.slice(lookahead)];
}

/** The script a shell is given with `-c`, `null` for any other command. */
function shellScriptOf(command: readonly string[]): string | null {
  const [program, ...rest] = stripEnvPrefixes([...command]);
  if (!SHELLS.has(program ? path.basename(program) : '')) return null;
  for (const [index, flag] of rest.entries()) {
    if (!flag.startsWith('-') || flag === '--') return null;
    if (SHELL_C_FLAG_PATTERN.test(flag)) return rest[index + 1] ?? null;
  }
  return null;
}

/** The commands a command line runs: itself, or each step of the script a shell is given. */
export function commandsOf(command: readonly string[]): string[][] {
  const script = shellScriptOf(command);
  return script === null
    ? [stripEnvPrefixes([...command])]
    : splitTopLevelShellSteps(script).map((step) =>
        stripLeadingPrefixes(tokenizeShellStep(step)),
      );
}

/** Parses a `devkit run` or `devkit run` step strictly into wrapper tokens (before `--`) and child tokens. */
export function parseQueueWrapperStep(
  tokens: readonly string[],
): QueueWrapperInfo | null {
  const first = tokens[0];
  if (first === undefined) return null;
  const base = path.basename(first);
  let args: string[];
  if (base === 'devkit-run') {
    args = tokens.slice(1);
  } else if (base === 'devkit' && tokens[1] === 'run') {
    args = tokens.slice(2);
  } else {
    return null;
  }

  const separator = args.indexOf('--');
  const wrapperTokens = separator === -1 ? args : args.slice(0, separator);
  const childTokens = separator === -1 ? [] : args.slice(separator + 1);
  const observeOnly = wrapperTokens.includes('--observe-only');
  const wait = wrapperTokens[wrapperTokens.indexOf('--kind') + 1] === 'wait';

  let project: string | null = null;
  for (let i = 0; i < wrapperTokens.length; i += 1) {
    const token = wrapperTokens[i];
    if (token === '--project') {
      const value = wrapperTokens[i + 1];
      if (value !== undefined && PROJECT_FLAG_VALUE_PATTERN.test(value)) {
        project = value;
      }
      i += 1;
    } else if (token?.startsWith('--project=')) {
      const value = token.slice('--project='.length);
      if (PROJECT_FLAG_VALUE_PATTERN.test(value)) project = value;
    }
  }

  const hasPlan = wrapperTokens.some(
    (token) => token === '--plan' || token.startsWith('--plan='),
  );
  /* A wait has no steps to plan: a loop of its shell looks for one event. */
  const script = hasPlan || wait ? null : shellScriptOf(childTokens);
  const compoundShellWithoutPlan =
    script !== null && splitTopLevelShellSteps(script).length > 1;

  return {
    wrapperTokens,
    childTokens,
    observeOnly,
    wait,
    project,
    compoundShellWithoutPlan,
  };
}
