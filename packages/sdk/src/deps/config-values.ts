/**
 * Reading the values of `.npmrc` and `bunfig.toml` the way `bun install` reads them, except that
 * a value `devkit-deps` cannot use is a refusal that names it. Bun leaves an unset `${NAME}` in
 * place and fails later with an unrelated message, or drops an unset `$NAME` from `bunfig.toml`
 * with a warning; an upgrade must not decide anything from a value nobody meant.
 */

/** A configuration value `devkit-deps` cannot use, named by the file and key that hold it. */
export class DepsConfigRefusal extends Error {
  readonly code = 'deps-registry-config-invalid';
  constructor(message: string, options?: ErrorOptions) {
    super(`deps-registry-config-invalid: ${message}`, options);
    this.name = 'DepsConfigRefusal';
  }
}

export type Environment = Readonly<Record<string, string | undefined>>;

/** Where a value was written, for the refusal that names it. */
export interface ValueSource {
  readonly file: string;
  readonly key: string;
}

/**
 * Replace each `${NAME}` (and, with `bare`, each `$NAME`) with its value. `${NAME?}` is empty when
 * the variable is unset, as in npm and Bun; any other unset variable is a refusal.
 */
export function expandVariables(
  value: string,
  environment: Environment,
  source: ValueSource,
  bare: boolean,
): string {
  const pattern = bare
    ? /\$\{([A-Za-z_][A-Za-z0-9_]*)(\?)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu
    : /\$\{([A-Za-z_][A-Za-z0-9_]*)(\?)?\}/gu;
  return value.replace(
    pattern,
    (
      _match,
      braced: string | undefined,
      optional: string | undefined,
      plain: string | undefined,
    ) => {
      const name = braced ?? plain ?? '';
      const resolved = environment[name];
      if (resolved !== undefined) return resolved;
      if (optional === '?') return '';
      throw new DepsConfigRefusal(
        `${source.file}: ${source.key} names the environment variable ${name}, which is not set`,
      );
    },
  );
}

/**
 * The value of one `.npmrc` line after `=`: a quoted value is taken whole; an unquoted one ends
 * at the first `;` or `#` that is not escaped, with the escapes removed.
 */
export function npmrcValue(raw: string): string {
  const trimmed = raw.trim();
  const quote = trimmed.charAt(0);
  if ((quote === '"' || quote === "'") && trimmed.endsWith(quote) && trimmed.length > 1)
    return trimmed.slice(1, -1);
  let value = '';
  for (let index = 0; index < trimmed.length; index += 1) {
    const character = trimmed.charAt(index);
    const next = trimmed.charAt(index + 1);
    if (character === '\\' && (next === ';' || next === '#')) {
      value += next;
      index += 1;
      continue;
    }
    if (character === ';' || character === '#') break;
    value += character;
  }
  return value.trim();
}

/** Parse `raw` as a registry URL (`http:` or `https:`), refusing anything else by its source. */
export function registryUrl(raw: string, source: ValueSource): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (cause) {
    throw new DepsConfigRefusal(`${source.file}: ${source.key} is not a URL`, { cause });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new DepsConfigRefusal(
      `${source.file}: ${source.key} uses ${url.protocol}, not http: or https:`,
    );
  return url;
}

/** `host[:port]/path/` of `url` with the default port of its scheme dropped, as `.npmrc` keys it. */
export function credentialKeyBase(url: URL): string {
  const defaultPort =
    (url.protocol === 'https:' && url.port === '443') ||
    (url.protocol === 'http:' && url.port === '80');
  const host =
    defaultPort || url.port === '' ? url.hostname : `${url.hostname}:${url.port}`;
  const pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  return `//${host}${pathname}`;
}

/** The `Authorization` value of a user and password, as Basic credentials. */
export function basicAuthorization(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}
