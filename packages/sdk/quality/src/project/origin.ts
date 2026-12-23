import { RepositoryIdSchema } from '../repository-content-contract.ts';

/**
 * The path a remote address names, without its host and `.git`: `owner/name`, or longer where a
 * forge nests groups. `null` when the address names no owner. The address may be a URL, the
 * `host:owner/name` form, or a directory.
 */
export function originPath(origin: string): string | null {
  const address = origin.trim().replace(/\/+$/, '');
  const url = /^[\w.+-]+:\/\/[^/]*\/(.*)$/.exec(address);
  const written = url?.[1] ?? address.slice(address.indexOf(':') + 1);
  const segments = written
    .replace(/\.git$/, '')
    .split('/')
    .filter((segment) => segment !== '');
  return segments.length < 2 ? null : segments.join('/');
}

/** The repository a remote address names, as `owner/name`; `null` when it names no owner. */
export function repositoryKey(origin: string): string | null {
  const key = originPath(origin)?.split('/').slice(-2).join('/');
  return RepositoryIdSchema.safeParse(key).success ? (key ?? null) : null;
}

/**
 * Whether `declared` names the repository found at `path`. Forges compare names without case. A
 * repository inside nested groups may be declared by its whole path or by its last two segments.
 */
export function namesRepository(declared: string, path: string): boolean {
  const [name, found] = [declared.toLowerCase(), path.toLowerCase()];
  return name === found || (name.includes('/') && found.endsWith(`/${name}`));
}
