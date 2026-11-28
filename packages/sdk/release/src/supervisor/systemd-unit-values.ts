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

/** ExecStart has its own argv grammar and expands both `$` and `%`. */
export function encodeArgv(value: string): string {
  return `"${assertSingleLine(value, 'ExecStart argument')
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('$', '$$')
    .replaceAll('%', '%%')}"`;
}

export function encodeEnvironment(name: string, value: string): string {
  return encodeScalar(`${name}=${value}`, 'Environment');
}
