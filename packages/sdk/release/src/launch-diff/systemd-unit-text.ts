interface ParsedUnitFileDirectives {
  readonly execStartArgv: string[] | null;
  readonly workingDirectory: string | null;
  readonly environment: Record<string, string>;
  readonly environmentFiles: string[];
  readonly standardOutput: string | null;
  readonly standardError: string | null;
  readonly logNamespace: string | null;
  readonly hasExplicitStartLimitInterval: boolean;
  readonly hasExplicitStartLimitBurst: boolean;
}

/** Decode systemd path C-escapes (`\xHH`, `%%`, `\s`, etc.) back to UTF-8 text. */
export function unescapeSystemdBytes(raw: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  let index = 0;
  while (index < raw.length) {
    const ch = raw[index];
    if (ch === undefined) break;
    if (ch === '%' && raw[index + 1] === '%') {
      bytes.push(0x25);
      index += 2;
      continue;
    }
    if (ch === '\\' && index + 1 < raw.length) {
      const next = raw[index + 1];
      if (next === 'x' && index + 3 < raw.length) {
        const hex = raw.slice(index + 2, index + 4);
        if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
          bytes.push(Number.parseInt(hex, 16));
          index += 4;
          continue;
        }
      }
      const simple: Record<string, number> = {
        '\\': 0x5c,
        '"': 0x22,
        "'": 0x27,
        s: 0x20,
        t: 0x09,
        n: 0x0a,
        r: 0x0d,
      };
      if (next !== undefined && next in simple) {
        const mapped = simple[next];
        if (mapped !== undefined) bytes.push(mapped);
        index += 2;
        continue;
      }
    }
    const codePoint = raw.codePointAt(index);
    if (codePoint === undefined) break;
    const glyph = String.fromCodePoint(codePoint);
    for (const byte of encoder.encode(glyph)) bytes.push(byte);
    index += glyph.length;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
}

/** Tokenize systemd quoted words (`ExecStart=`, `Environment=`), preserving quoted spaces. */
export function tokenizeSystemdWords(
  raw: string,
  options: { readonly unescapeDollar: boolean },
): string[] {
  const words: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let index = 0;

  while (index < raw.length) {
    const ch = raw[index];
    if (ch === undefined) break;
    if (quote === null) {
      if (/\s/u.test(ch)) {
        if (inToken) {
          words.push(current);
          current = '';
          inToken = false;
        }
        index += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        inToken = true;
        index += 1;
        continue;
      }
      inToken = true;
      if (ch === '\\' && index + 1 < raw.length) {
        const next = raw[index + 1];
        current += next ?? '';
        index += 2;
        continue;
      }
      if (ch === '%' && raw[index + 1] === '%') {
        current += '%';
        index += 2;
        continue;
      }
      if (options.unescapeDollar && ch === '$' && raw[index + 1] === '$') {
        current += '$';
        index += 2;
        continue;
      }
      current += ch;
      index += 1;
      continue;
    }

    if (ch === quote) {
      quote = null;
      index += 1;
      continue;
    }
    if (quote === '"' && ch === '\\' && index + 1 < raw.length) {
      const next = raw[index + 1];
      const simple: Record<string, string> = {
        '\\': '\\',
        '"': '"',
        n: '\n',
        r: '\r',
        t: '\t',
      };
      current += (next !== undefined ? simple[next] : undefined) ?? next ?? '';
      index += 2;
      continue;
    }
    if (ch === '%' && raw[index + 1] === '%') {
      current += '%';
      index += 2;
      continue;
    }
    if (options.unescapeDollar && ch === '$' && raw[index + 1] === '$') {
      current += '$';
      index += 2;
      continue;
    }
    current += ch;
    index += 1;
  }

  if (inToken) words.push(current);
  return words;
}

/** The argv the process reports: after `@` the first word is the file and the second is `argv[0]`. */
function startedArgv([program = '', ...rest]: readonly string[]): string[] {
  const flags = /^[-@+:!]+(?=\/)/u.exec(program)?.[0] ?? '';
  if (flags.includes('@') && rest.length > 0) return rest;
  return [program.slice(flags.length), ...rest];
}

function joinUnitFileLines(unitText: string): string[] {
  const lines: string[] = [];
  let pending: string | null = null;
  for (const rawLine of unitText.split(/\r?\n/u)) {
    const trimmedStart = rawLine.trimStart();
    if (trimmedStart.startsWith('#') || trimmedStart.startsWith(';')) continue;
    const combined: string = pending === null ? rawLine : `${pending} ${rawLine}`;
    if (combined.endsWith('\\')) {
      pending = combined.slice(0, -1);
    } else {
      lines.push(combined);
      pending = null;
    }
  }
  if (pending !== null) lines.push(pending);
  return lines;
}

/** Parse relevant `[Unit]` and `[Service]` directives from `systemctl cat` unit text. */
export function parseUnitFileDirectives(unitText: string): ParsedUnitFileDirectives {
  let section: string | null = null;
  let execStartArgv: string[] | null = null;
  let workingDirectory: string | null = null;
  let environment: Record<string, string> = {};
  let environmentFiles: string[] = [];
  let standardOutput: string | null = null;
  let standardError: string | null = null;
  let logNamespace: string | null = null;
  let hasExplicitStartLimitInterval = false;
  let hasExplicitStartLimitBurst = false;

  for (const line of joinUnitFileLines(unitText)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim();
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();

    if (section === 'Unit') {
      if (key === 'StartLimitIntervalSec' || key === 'StartLimitInterval') {
        hasExplicitStartLimitInterval = value !== '';
      } else if (key === 'StartLimitBurst') {
        hasExplicitStartLimitBurst = value !== '';
      }
      continue;
    }
    if (section !== 'Service') continue;

    if (key === 'ExecStart') {
      if (value === '') {
        execStartArgv = null;
      } else {
        const tokens = tokenizeSystemdWords(value, { unescapeDollar: true });
        if (tokens.length > 0) execStartArgv = startedArgv(tokens);
      }
    } else if (key === 'WorkingDirectory') {
      workingDirectory = value === '' ? null : unescapeSystemdBytes(value);
    } else if (key === 'Environment') {
      if (value === '') {
        environment = {};
      } else {
        for (const token of tokenizeSystemdWords(value, { unescapeDollar: false })) {
          const separator = token.indexOf('=');
          if (separator < 1) continue;
          environment[token.slice(0, separator)] = token.slice(separator + 1);
        }
      }
    } else if (key === 'EnvironmentFile') {
      if (value === '') {
        environmentFiles = [];
      } else {
        const cleaned = unescapeSystemdBytes(value.replace(/^-/u, '').trim());
        if (cleaned !== '') environmentFiles.push(cleaned);
      }
    } else if (key === 'StandardOutput') {
      standardOutput = value === '' ? null : value;
    } else if (key === 'StandardError') {
      standardError = value === '' ? null : value;
    } else if (key === 'LogNamespace') {
      logNamespace = value === '' ? null : value;
    }
  }

  return {
    execStartArgv,
    workingDirectory,
    environment,
    environmentFiles,
    standardOutput,
    standardError,
    logNamespace,
    hasExplicitStartLimitInterval,
    hasExplicitStartLimitBurst,
  };
}
