import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../fs-presence.ts';
import {
  basicAuthorization,
  credentialKeyBase,
  DepsConfigRefusal,
  type Environment,
  expandVariables,
  npmrcValue,
  registryUrl,
  type ValueSource,
} from './config-values.ts';
import { parseMinimumReleaseAge, type ReleaseAgePolicy } from './release-age.ts';

/**
 * The registries `bun install` asks for one install root, and the credential it sends each,
 * read from the same places in the same order (Bun's `.npmrc` and `bunfig.toml` documentation,
 * checked against `bun install` 1.4.5 on a loopback registry):
 *
 * 1. the user's `.npmrc` (`$XDG_CONFIG_HOME/.npmrc` when that variable is an absolute path,
 *    else `~/.npmrc`), then the install root's `.npmrc`;
 * 2. the user's `.bunfig.toml` (the same choice of directory), then the root's `bunfig.toml`;
 * 3. `NPM_CONFIG_REGISTRY` (or `npm_config_registry`), then `BUN_CONFIG_REGISTRY`.
 *
 * A later source replaces the registry an earlier one named. A credential written beside the
 * registry URL (a `bunfig.toml` token or user, a user in the URL, `BUN_CONFIG_TOKEN` or
 * `NPM_CONFIG_TOKEN` for the default registry) wins over the `.npmrc` lines for its host, which
 * are matched by dropping one path segment at a time; a user in an `.npmrc` `registry=` line is
 * the one credential such a line replaces.
 *
 * The files are read as Bun reads them: through a symbolic link (a dotfile manager's `~/.npmrc`),
 * an empty file as empty, and a file that cannot be read is passed over, as Bun passes it over;
 * the plan names each file passed over. The same `bunfig.toml` files give the quarantine of fresh
 * versions (`release-age.ts`), the local file's keys over the global file's.
 */

export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
const MAX_CONFIG_BYTES = 65_536;

export interface RegistryEndpoint {
  /** The registry's base URL without credentials or a trailing slash. */
  readonly url: string;
  /** The `Authorization` header its requests carry, or `null` for none. */
  readonly authorization: string | null;
}

export interface RegistryConfig {
  readonly defaultRegistry: RegistryEndpoint;
  readonly scopes: Readonly<Record<string, RegistryEndpoint>>;
  /** `install.minimumReleaseAge` when it holds anything back, else `null`. */
  readonly releaseAge: ReleaseAgePolicy | null;
  /** Configuration files that exist and could not be read, passed over as `bun install` does. */
  readonly unread: readonly UnreadConfigFile[];
}

/** A configuration file passed over, and why. */
export interface UnreadConfigFile {
  readonly file: string;
  readonly reason: string;
}

interface DeclaredRegistry {
  readonly url: URL;
  /** A credential written beside the URL. */
  readonly credential: string | null;
  /** True when `credential` came from the userinfo of an `.npmrc` `registry=` line. */
  readonly fromNpmrcLine: boolean;
}

interface Layer {
  registry?: DeclaredRegistry;
  scopes: Record<string, DeclaredRegistry>;
  minimumReleaseAge?: { seconds: number; source: string };
  minimumReleaseAgeExcludes?: readonly string[];
}

type CredentialField = '_authToken' | '_auth' | 'username' | '_password';
const CREDENTIAL_FIELDS: readonly CredentialField[] = [
  '_authToken',
  '_auth',
  'username',
  '_password',
];

function credentialField(name: string): CredentialField | null {
  return CREDENTIAL_FIELDS.find((field) => field === name) ?? null;
}

const CREDENTIAL_KEY = /^(\/\/.+?)\/?:(_authToken|_auth|username|_password)$/u;
const SCOPE_KEY = /^(@[^/:\s]+):registry$/u;

function userinfoCredential(url: URL): string | null {
  if (url.username === '' && url.password === '') return null;
  return basicAuthorization(
    decodeURIComponent(url.username),
    decodeURIComponent(url.password),
  );
}

function declared(
  raw: string,
  source: ValueSource,
  fromNpmrcLine: boolean,
): DeclaredRegistry {
  const url = registryUrl(raw, source);
  return { url, credential: userinfoCredential(url), fromNpmrcLine };
}

/** Why an existing configuration file cannot be read, or `null` when it was. */
function unreadableReason(cause: unknown): string {
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : String(cause);
}

/**
 * The text of a configuration file, following a symbolic link; `null` when there is none. A file
 * that exists and cannot be read is recorded in `unread` and read as absent, as `bun install`
 * passes it over.
 */
async function readConfigFile(
  file: string,
  unread: UnreadConfigFile[],
): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (cause) {
    if (isMissing(cause)) return null;
    unread.push({ file, reason: unreadableReason(cause) });
    return null;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      unread.push({ file, reason: 'not a regular file' });
      return null;
    }
    if (metadata.size > MAX_CONFIG_BYTES) {
      unread.push({ file, reason: `larger than ${MAX_CONFIG_BYTES} bytes` });
      return null;
    }
    return await handle.readFile('utf8');
  } catch (cause) {
    unread.push({ file, reason: unreadableReason(cause) });
    return null;
  } finally {
    await handle.close();
  }
}

async function readNpmrc(
  file: string,
  environment: Environment,
  credentials: Map<string, Map<CredentialField, string>>,
  unread: UnreadConfigFile[],
): Promise<Layer> {
  const layer: Layer = { scopes: {} };
  const text = await readConfigFile(file, unread);
  if (text === null) return layer;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const equals = trimmed.indexOf('=');
    if (equals <= 0) continue;
    const key = trimmed.slice(0, equals).trim();
    const source = { file, key };
    const credentialKey = CREDENTIAL_KEY.exec(key);
    const scopeKey = SCOPE_KEY.exec(key);
    if (key !== 'registry' && credentialKey === null && scopeKey === null) continue;
    const value = expandVariables(
      npmrcValue(trimmed.slice(equals + 1)),
      environment,
      source,
      false,
    );
    if (key === 'registry') layer.registry = declared(value, source, true);
    else if (scopeKey?.[1] !== undefined)
      layer.scopes[scopeKey[1]] = declared(value, source, true);
    else if (credentialKey?.[1] !== undefined && credentialKey[2] !== undefined) {
      const base = `${credentialKey[1]}/`;
      const fields = credentials.get(base) ?? new Map<CredentialField, string>();
      const field = credentialField(credentialKey[2]);
      if (field !== null) fields.set(field, value);
      credentials.set(base, fields);
    }
  }
  return layer;
}

const BunfigRegistrySchema = z.union([
  z.string(),
  z.looseObject({
    url: z.string(),
    token: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
  }),
]);
const BunfigSchema = z.looseObject({
  install: z
    .looseObject({
      registry: BunfigRegistrySchema.optional(),
      scopes: z.record(z.string(), BunfigRegistrySchema).optional(),
      minimumReleaseAge: z.unknown().optional(),
      minimumReleaseAgeExcludes: z.array(z.string()).optional(),
    })
    .optional(),
});

function bunfigRegistry(
  value: z.infer<typeof BunfigRegistrySchema>,
  environment: Environment,
  file: string,
  key: string,
): DeclaredRegistry {
  const expand = (raw: string, field: string) =>
    expandVariables(raw, environment, { file, key: `${key}.${field}` }, true);
  if (typeof value === 'string')
    return declared(expand(value, 'url').trim(), { file, key }, false);
  const url = registryUrl(expand(value.url, 'url').trim(), { file, key: `${key}.url` });
  const token = value.token === undefined ? '' : expand(value.token, 'token');
  const username = value.username === undefined ? '' : expand(value.username, 'username');
  const password = value.password === undefined ? '' : expand(value.password, 'password');
  const credential =
    token !== ''
      ? `Bearer ${token}`
      : username !== '' || password !== ''
        ? basicAuthorization(username, password)
        : userinfoCredential(url);
  return { url, credential, fromNpmrcLine: false };
}

async function readBunfig(
  file: string,
  environment: Environment,
  unread: UnreadConfigFile[],
): Promise<Layer> {
  const layer: Layer = { scopes: {} };
  const text = await readConfigFile(file, unread);
  if (text === null) return layer;
  let parsed: z.infer<typeof BunfigSchema>;
  try {
    parsed = BunfigSchema.parse(Bun.TOML.parse(text));
  } catch (cause) {
    throw new DepsConfigRefusal(`${file}: [install] registry settings cannot be read`, {
      cause,
    });
  }
  const install = parsed.install;
  if (install?.minimumReleaseAge !== undefined) {
    const key = 'install.minimumReleaseAge';
    layer.minimumReleaseAge = {
      seconds: parseMinimumReleaseAge(install.minimumReleaseAge, { file, key }),
      source: `${file} (${key})`,
    };
  }
  if (install?.minimumReleaseAgeExcludes !== undefined)
    layer.minimumReleaseAgeExcludes = install.minimumReleaseAgeExcludes;
  if (install?.registry !== undefined)
    layer.registry = bunfigRegistry(
      install.registry,
      environment,
      file,
      'install.registry',
    );
  for (const [scope, value] of Object.entries(install?.scopes ?? {})) {
    const name = scope.startsWith('@') ? scope : `@${scope}`;
    layer.scopes[name] = bunfigRegistry(
      value,
      environment,
      file,
      `install.scopes.${scope}`,
    );
  }
  return layer;
}

function npmrcCredential(
  url: URL,
  credentials: ReadonlyMap<string, ReadonlyMap<CredentialField, string>>,
): string | null {
  const base = credentialKeyBase(url);
  const segments = base.slice(2).split('/').filter(Boolean);
  for (let length = segments.length; length >= 1; length -= 1) {
    const fields = credentials.get(`//${segments.slice(0, length).join('/')}/`);
    if (fields === undefined) continue;
    const token = fields.get('_authToken');
    if (token) return `Bearer ${token}`;
    const auth = fields.get('_auth');
    if (auth) return `Basic ${auth}`;
    const username = fields.get('username');
    const password = fields.get('_password');
    if (username && password)
      return basicAuthorization(
        username,
        Buffer.from(password, 'base64').toString('utf8'),
      );
  }
  return null;
}

function endpoint(
  registry: DeclaredRegistry,
  credentials: ReadonlyMap<string, ReadonlyMap<CredentialField, string>>,
  environmentToken: string | null,
): RegistryEndpoint {
  const bare = new URL(registry.url.href);
  bare.username = '';
  bare.password = '';
  const authorization =
    (registry.fromNpmrcLine ? null : registry.credential) ??
    environmentToken ??
    npmrcCredential(registry.url, credentials) ??
    registry.credential;
  return { url: bare.href.replace(/\/+$/u, ''), authorization };
}

function environmentRegistry(environment: Environment): DeclaredRegistry | undefined {
  for (const key of [
    'BUN_CONFIG_REGISTRY',
    'NPM_CONFIG_REGISTRY',
    'npm_config_registry',
  ]) {
    const value = environment[key];
    if (value !== undefined && value !== '')
      return declared(value.trim(), { file: 'the environment', key }, false);
  }
  return undefined;
}

function environmentToken(environment: Environment): string | null {
  for (const key of ['BUN_CONFIG_TOKEN', 'NPM_CONFIG_TOKEN', 'npm_config_token']) {
    const value = environment[key];
    if (value !== undefined && value !== '') return `Bearer ${value}`;
  }
  return null;
}

/** The registries and credentials `bun install` uses in `installRoot`. */
export async function readRegistryConfig(input: {
  readonly installRoot: string;
  readonly environment: Environment;
}): Promise<RegistryConfig> {
  const { environment } = input;
  // program-folder: where Bun looks for its own settings.
  const xdg = environment.XDG_CONFIG_HOME;
  const userDirectory =
    xdg !== undefined && path.isAbsolute(xdg) ? xdg : (environment.HOME ?? homedir());
  const credentials = new Map<string, Map<CredentialField, string>>();
  const unread: UnreadConfigFile[] = [];
  const layers = [
    await readNpmrc(path.join(userDirectory, '.npmrc'), environment, credentials, unread),
    await readNpmrc(
      path.join(input.installRoot, '.npmrc'),
      environment,
      credentials,
      unread,
    ),
    await readBunfig(path.join(userDirectory, '.bunfig.toml'), environment, unread),
    await readBunfig(path.join(input.installRoot, 'bunfig.toml'), environment, unread),
  ];
  let registry: DeclaredRegistry = {
    url: new URL(`${DEFAULT_NPM_REGISTRY}/`),
    credential: null,
    fromNpmrcLine: false,
  };
  const scopes: Record<string, DeclaredRegistry> = {};
  let age: Layer['minimumReleaseAge'];
  let excludes: readonly string[] = [];
  for (const layer of layers) {
    if (layer.registry !== undefined) registry = layer.registry;
    Object.assign(scopes, layer.scopes);
    age = layer.minimumReleaseAge ?? age;
    excludes = layer.minimumReleaseAgeExcludes ?? excludes;
  }
  registry = environmentRegistry(environment) ?? registry;
  return {
    defaultRegistry: endpoint(registry, credentials, environmentToken(environment)),
    scopes: Object.fromEntries(
      Object.entries(scopes).map(([scope, declaredScope]) => [
        scope,
        endpoint(declaredScope, credentials, null),
      ]),
    ),
    releaseAge:
      age === undefined || age.seconds === 0
        ? null
        : { minimumSeconds: age.seconds, source: age.source, excludes },
    unread,
  };
}

/** The registry a package is asked from: its scope's, else the default. */
export function registryForPackage(
  packageName: string,
  config: RegistryConfig,
): RegistryEndpoint {
  if (packageName.startsWith('@')) {
    const scope = packageName.slice(0, packageName.indexOf('/'));
    const scoped = config.scopes[scope];
    if (scoped !== undefined) return scoped;
  }
  return config.defaultRegistry;
}
