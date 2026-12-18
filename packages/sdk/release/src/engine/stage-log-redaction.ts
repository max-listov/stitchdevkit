const REDACTED = '[redacted]';
const MIN_REDACTION_LENGTH = 4;

/** Public browser/client env prefixes whose values are public unless credential-bearing. */
const PUBLIC_ENVIRONMENT_PREFIX =
  /^(?:NEXT_PUBLIC|VITE|PUBLIC|NUXT_PUBLIC|REACT_APP|EXPO_PUBLIC)_/i;

/**
 * Unambiguously non-secret identity, runtime, and database-name keys that must never redact
 * systemd unit names or project identifiers unless their value itself carries credentials.
 */
const NON_SECRET_ENVIRONMENT_KEYS = new Set([
  'NODE_ENV',
  'APP_ENV',
  'BUN_ENV',
  'ENV',
  'ENVIRONMENT',
  'APP_NAME',
  'APP_SLUG',
  'APP_ID',
  'SERVICE_NAME',
  'PROJECT_ID',
  'PROJECT_NAME',
  'SITE_NAME',
  'SITE_SLUG',
  'HOST',
  'HOSTNAME',
  'PORT',
  'TZ',
  'LANG',
  'LOG_LEVEL',
  'LOG_FORMAT',
  'DEBUG',
  'PWD',
  'PGDATABASE',
  'PGUSER',
  'PGHOST',
  'PGPORT',
  'POSTGRES_DB',
  'POSTGRES_USER',
  'POSTGRES_HOST',
  'POSTGRES_PORT',
  'DB_NAME',
  'DB_USER',
  'DB_HOST',
  'DB_PORT',
  'MYSQL_DATABASE',
  'MYSQL_USER',
  'MYSQL_HOST',
  'MYSQL_PORT',
  'REDIS_HOST',
  'REDIS_PORT',
  'REDIS_DB',
]);

/**
 * Trivial non-secret literal values (booleans, runtime modes, log levels, loopback hosts, ports)
 * that would corrupt ordinary log output if replaced as literal substrings.
 */
const TRIVIAL_NON_SECRET_VALUE =
  /^(?:true|false|null|undefined|none|yes|no|on|off|production|development|staging|test|local|info|warn|warning|debug|error|trace|fatal|localhost|127\.0\.0\.1|0\.0\.0\.0|\d{1,5})$/i;

/** Trailing key segments describing metadata about a secret rather than a secret value itself. */
const NON_SECRET_METADATA_SUFFIX = new Set([
  'ID',
  'NAME',
  'HEADER',
  'HEADERS',
  'PREFIX',
  'SUFFIX',
  'ISSUER',
  'AUDIENCE',
  'TTL',
  'EXPIRY',
  'EXPIRES',
  'LIFETIME',
  'ALGO',
  'ALGORITHM',
  'LENGTH',
  'ROUNDS',
  'COST',
  'PATH',
  'FILE',
  'DIR',
  'ENABLED',
  'REQUIRED',
  'OPTIONAL',
  'MODE',
  'TYPE',
  'FORMAT',
  'STRATEGY',
  'PROVIDER',
  'URL',
  'URI',
  'ENDPOINT',
  'DOMAIN',
  'HOST',
  'HOSTNAME',
  'PORT',
  'REGION',
  'EMAIL',
  'USERNAME',
  'USER',
  'SECONDS',
  'MS',
  'MINUTES',
  'HOURS',
  'DAYS',
  'IN',
  'AGE',
  'COUNT',
  'LIMIT',
  'SIZE',
  'TIMEOUT',
]);

/** Qualifiers immediately preceding `KEY`/`KEYS` that denote a public key or non-secret identifier. */
const NON_SECRET_KEY_QUALIFIER = new Set([
  'PUBLIC',
  'PUBLISHABLE',
  'PROJECT',
  'TENANT',
  'CACHE',
  'STORAGE',
  'BUCKET',
  'OBJECT',
  'ROUTE',
  'SORT',
  'PARTITION',
  'PRIMARY',
  'FOREIGN',
  'LOCALE',
  'I18N',
  'TRANSLATION',
  'FEATURE',
  'FLAG',
  'METRIC',
  'REDIS',
  'SITE',
]);

/** Database/broker connection-string keys whose full value is redacted without splitting bare names. */
const DATABASE_CONNECTION_KEY =
  /^(?:.*_)?(?:DATABASE_URL|DATABASE_URI|DB_URL|DB_URI|DIRECT_URL|SHADOW_DATABASE_URL|POSTGRES_URL|POSTGRESQL_URL|MYSQL_URL|MONGO_URL|MONGODB_URI|MONGODB_URL|REDIS_URL|AMQP_URL|AMQPS_URL|CONNECTION_STRING|CONN_STR)$/;

/** Direct secret segments or compound endings (such as `PGPASSWORD`, `APIKEY`, `BOTTOKEN`). */
const DIRECT_SECRET_SEGMENT =
  /^(?:SECRETS?|.*SECRET|TOKENS?|.*TOKEN|PASSWORDS?|.*PASSWORD|PASSWD|.*PASSWD|PASSPHRASE|.*PASSPHRASE|CREDENTIALS?|CREDS|AUTHORIZATION|DSN|APIKEY|PRIVATEKEY|ACCESSKEY|AUTHKEY|SIGNINGKEY|ENCRYPTIONKEY|MASTERKEY)$/;

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const URL_WITH_USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/\s?#]*@/i;
const AUTH_SCHEME_VALUE = /^(?:Bearer|Basic)\s+(\S{4,})$/i;

/** Value patterns that unmistakably identify a secret regardless of its environment key name. */
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /^eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/,
  /^(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/,
  /^sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{16,}/,
  /^whsec_[A-Za-z0-9+/=_-]{10,}/,
  /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /^github_pat_[A-Za-z0-9_]{20,}/,
  /^glpat-[A-Za-z0-9_-]{16,}/,
  /^npm_[A-Za-z0-9]{20,}/,
  /^xox[baprs]-[A-Za-z0-9-]{16,}/,
  /^AIza[0-9A-Za-z_-]{20,}/,
  /^(?:AKIA|ASIA)[0-9A-Z]{16}$/,
  /^\d{6,}:[A-Za-z0-9_-]{20,}$/,
];

export interface StageLogRedactionSource {
  readonly environment: Readonly<Record<string, string>>;
  /** Full connection strings issued by the node for this deployment. */
  readonly databaseValues?: readonly string[];
  /**
   * Authoritative per-variable secrecy from a project declaration version 2 (`env.variables[].secret`).
   * Overrides name-based heuristics for declared names (`true` redacts, `false` does not);
   * value-shape redaction (URL credentials and known token prefixes) still runs, and undeclared
   * names keep the heuristic fallback. Absent for version 1 and undeclared projects.
   */
  readonly declaredSecrecy?: ReadonlyMap<string, boolean>;
  /** Secret environment names declared by the project (`env.secret` / `environmentNames.required`). */
  readonly declaredSecrets?: readonly string[];
  /** Database connection environment names declared by the project (`environmentNames.database`). */
  readonly declaredDatabaseNames?: readonly string[];
  /** Plain non-secret environment names declared on the project's processes, ports, or state paths. */
  readonly declaredPlainNames?: readonly string[];
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Extracts credential-bearing URL strings and embedded passwords without extracting bare usernames
 * or database names that often match the deployment slug and systemd unit names.
 */
function extractUrlCredentials(value: string): string[] | null {
  if (!URL_SCHEME.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (!parsed.username && !parsed.password) return null;
    const extracted = [value];
    if (parsed.password) {
      extracted.push(parsed.password);
      const decoded = safeDecodeURIComponent(parsed.password);
      if (decoded !== parsed.password) extracted.push(decoded);
    }
    return extracted;
  } catch {
    return URL_WITH_USERINFO.test(value) ? [value] : null;
  }
}

function extractSecretValueShape(value: string): string[] | null {
  const authMatch = AUTH_SCHEME_VALUE.exec(value);
  if (authMatch) {
    const token = authMatch[1];
    return token ? [value, token] : [value];
  }
  if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) {
    return [value];
  }
  return null;
}

function isSecretEnvironmentKey(key: string): boolean {
  const upper = key.toUpperCase();
  const segments = upper.split('_').filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1] ?? '';
  if (NON_SECRET_METADATA_SUFFIX.has(last)) return false;
  if (segments.some((segment) => DIRECT_SECRET_SEGMENT.test(segment))) return true;
  if (segments.length >= 2 && (last === 'PASS' || last === 'PWD')) return true;
  if (
    segments.length >= 2 &&
    last === 'AUTH' &&
    (segments[segments.length - 2] === 'BASIC' ||
      segments[segments.length - 2] === 'BEARER')
  ) {
    return true;
  }
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment !== 'KEY' && segment !== 'KEYS') continue;
    const previous = index > 0 ? (segments[index - 1] ?? '') : '';
    if (previous && NON_SECRET_KEY_QUALIFIER.has(previous)) continue;
    return true;
  }
  return false;
}

function addRedactionValue(target: Set<string>, value: string): void {
  if (value.length < MIN_REDACTION_LENGTH) return;
  if (TRIVIAL_NON_SECRET_VALUE.test(value)) return;
  target.add(value);
}

/**
 * Selects only secret and credential-bearing values from a release environment. When a project
 * declaration version 2 supplies `declaredSecrecy`, its boolean decides for every declared name
 * while value-shape checks (credential-bearing URLs and known token prefixes) still catch secrets
 * regardless of declaration; undeclared names, version 1 declarations, and undeclared projects
 * rely on `declaredSecrets` and name heuristics so plain identifiers stay readable in stage logs.
 */
export function selectStageLogRedactionValues(source: StageLogRedactionSource): string[] {
  const declaredSecrets = new Set(source.declaredSecrets ?? []);
  const declaredDatabaseNames = new Set(source.declaredDatabaseNames ?? []);
  const declaredPlainNames = new Set(source.declaredPlainNames ?? []);
  const values = new Set<string>();

  for (const [key, value] of Object.entries(source.environment)) {
    if (value.length < MIN_REDACTION_LENGTH) continue;

    const urlCredentials = extractUrlCredentials(value);
    if (urlCredentials) {
      for (const secret of urlCredentials) addRedactionValue(values, secret);
      continue;
    }

    const secretShape = extractSecretValueShape(value);
    if (secretShape) {
      for (const secret of secretShape) addRedactionValue(values, secret);
      continue;
    }

    const secrecy = source.declaredSecrecy?.get(key);
    if (secrecy !== undefined) {
      if (secrecy) addRedactionValue(values, value);
      continue;
    }

    const upper = key.toUpperCase();
    if (declaredDatabaseNames.has(key) || DATABASE_CONNECTION_KEY.test(upper)) {
      addRedactionValue(values, value);
      continue;
    }

    if (PUBLIC_ENVIRONMENT_PREFIX.test(key) || NON_SECRET_ENVIRONMENT_KEYS.has(upper)) {
      continue;
    }

    if (declaredPlainNames.has(key) && !declaredSecrets.has(key)) {
      continue;
    }

    if (declaredSecrets.has(key) || isSecretEnvironmentKey(key)) {
      addRedactionValue(values, value);
    }
  }

  for (const databaseValue of source.databaseValues ?? []) {
    addRedactionValue(values, databaseValue);
    const urlCredentials = extractUrlCredentials(databaseValue);
    if (urlCredentials) {
      for (const secret of urlCredentials) addRedactionValue(values, secret);
    }
  }

  return [...values];
}

/** Literal, longest-first matches share one policy across streaming and complete text. */
export class StageLogRedaction {
  private readonly secrets: string[];
  private readonly pattern: RegExp | null;
  readonly carryReserve: number;

  constructor(secrets: readonly string[]) {
    this.secrets = [...new Set(secrets)]
      .filter((secret) => secret.length >= MIN_REDACTION_LENGTH)
      .sort((left, right) => right.length - left.length);
    this.pattern = this.secrets.length
      ? new RegExp(
          this.secrets
            .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('|'),
          'gu',
        )
      : null;
    // An incomplete value stays available even when it exceeds the usual carry reserve.
    this.carryReserve =
      Math.max(4_096, ...this.secrets.map((secret) => secret.length)) - 1;
  }

  redact(text: string): string {
    return this.pattern ? text.replace(this.pattern, REDACTED) : text;
  }

  /** Keep incomplete secrets and never cut through a complete replacement or UTF-16 pair. */
  prefixEnd(text: string, requestedEnd: number): number {
    let end = requestedEnd;
    for (const secret of this.secrets) {
      for (
        let length = Math.min(secret.length - 1, text.length);
        length > text.length - end;
        length--
      ) {
        if (text.endsWith(secret.slice(0, length))) {
          end = text.length - length;
          break;
        }
      }
    }
    if (this.pattern) {
      for (const match of text.matchAll(this.pattern)) {
        if (match.index >= end) break;
        if (match.index + match[0].length > end) {
          end = match.index;
          break;
        }
      }
    }
    const before = text.charCodeAt(end - 1);
    const after = text.charCodeAt(end);
    return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
      ? end - 1
      : end;
  }
}
