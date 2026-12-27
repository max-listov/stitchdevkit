import path from 'node:path';

export function assertSingleLine(value: string, directive: string): string {
  if (/\0|\r|\n/.test(value)) {
    throw new Error(`systemd ${directive} cannot contain line breaks or NUL bytes`);
  }
  return value;
}

/** Scalar text uses systemd's quoted-string grammar, not path or argv grammar. */
export function encodeScalar(value: string, directive: string): string {
  return `"${assertSingleLine(value, directive)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%')}"`;
}

/**
 * Path-valued directives reject shell-style quotes. Keep ordinary absolute
 * paths readable and C-escape bytes that split a systemd word.
 */
export function encodeSystemdAbsolutePath(value: string, directive: string): string {
  assertSingleLine(value, directive);
  if (!path.isAbsolute(value)) {
    throw new Error(`systemd ${directive} must be an absolute path`);
  }
  return [...new TextEncoder().encode(value)]
    .map((byte) => {
      const character = String.fromCharCode(byte);
      if (/^[A-Za-z0-9_./:@+,-]$/u.test(character)) return character;
      if (character === '%') return '%%';
      return `\\x${byte.toString(16).padStart(2, '0')}`;
    })
    .join('');
}

/**
 * ExecStart has its own argv grammar and expands both `$` and `%`. The `$` is doubled by a function:
 * in a replacement string `$$` is JavaScript's own escape for one `$`, and an argument `$HOME`, or
 * `${HOME}` anywhere in one, reached the unit as a variable systemd substituted.
 */
export function encodeArgv(value: string): string {
  return `"${assertSingleLine(value, 'ExecStart argument')
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('$', () => '$$')
    .replaceAll('%', '%%')}"`;
}

/** What the one `ExecStart=` of a unit starts: the link of a named start (`named-launcher.ts`) and the argv. */
interface UnitStart {
  readonly link: string | null;
  readonly argv: string[];
}

/**
 * The start of a unit read back from `encodeArgv`'s grammar, or `null` when the unit holds no
 * `ExecStart=`, several, or one this encoder did not write.
 */
export function decodeExecStart(unitContents: string): UnitStart | null {
  const lines = unitContents.split('\n').filter((line) => line.startsWith('ExecStart='));
  const [line] = lines;
  if (lines.length !== 1 || line === undefined) return null;
  const value = line.slice('ExecStart='.length);
  const named = value.startsWith('@');
  const words = named ? value.slice(1) : value;
  const argv: string[] = [];
  const word = /"((?:[^"\\$%]|\\[\\"]|\$\$|%%)*)"(?: |$)/y;
  while (word.lastIndex < words.length) {
    const match = word.exec(words);
    if (!match) return null;
    argv.push(
      (match[1] ?? '').replace(
        /\\([\\"])|\$\$|%%/g,
        (found, quoted?: string) => quoted ?? found[0] ?? '',
      ),
    );
  }
  const link = named ? (argv.shift() ?? null) : null;
  return argv.length > 0 ? { link, argv } : null;
}

export function encodeEnvironment(name: string, value: string): string {
  return encodeScalar(`${name}=${value}`, 'Environment');
}

/** The text of an `EnvironmentFile=` systemd reads back as these values: no `%` and no `$` is expanded in it. */
export function encodeEnvironmentFile(
  environment: Readonly<Record<string, string>>,
): string {
  return `${Object.entries(environment)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => {
      const line = assertSingleLine(value, `EnvironmentFile ${name}`);
      return `${name}="${line.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
    })
    .join('\n')}\n`;
}
