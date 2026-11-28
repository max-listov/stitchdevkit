import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, lstatOrNull, orNullWhenAbsent } from '../../../src/index.ts';
import {
  COMMIT_PLACEHOLDER,
  type LogFile,
  type LogRefusalReason,
} from './baseline-contract.ts';

/** What `lstat` says about a file, in the fields the inventory and its digest carry. */
export type LogFileFacts = Pick<
  LogFile,
  'path' | 'dev' | 'ino' | 'uid' | 'gid' | 'mode' | 'bytes'
>;

type LogFileInspection =
  | { status: 'ok'; facts: LogFileFacts }
  | { status: 'absent' }
  | { status: 'refused'; reason: LogRefusalReason };

/**
 * The second guard behind the allowed roots: prefixes of host files that belong to nobody's
 * project (journals, audit, databases). Host-specific monitoring agent prefixes enter through
 * `protectedPrefixes` so no external monitoring path is hardcoded in the library.
 */
const NEVER_TOUCH_PREFIXES: readonly string[] = [
  '/var/log/journal/',
  '/run/log/journal/',
  '/var/log/postgresql/',
  '/var/log/audit/',
];

/** System logs by name, with their rotations (`name`, `name.1`, `name.2.gz`). */
const NEVER_TOUCH_SYSTEM_LOGS = new Set([
  'auth.log',
  'btmp',
  'fail2ban.log',
  'faillog',
  'kern.log',
  'lastlog',
  'mail.err',
  'mail.log',
  'syslog',
  'ufw.log',
  'wtmp',
]);

/** The nginx logs every vhost writes into when it declares none of its own. */
const SHARED_NGINX_LOGS = new Set(['access.log', 'error.log']);

const SYSTEM_LOG_DIRECTORY = '/var/log';
const NGINX_LOG_DIRECTORY = '/var/log/nginx';

/** The PM2 daemon's own log, and the rotations pm2-logrotate makes of it (`pm2__DATE.log`). */
const PM2_DAEMON_LOG = /^pm2(\.log|__.*\.log)(\..*)?$/;

function rotatedFrom(name: string, base: string): boolean {
  return name === base || name.startsWith(`${base}.`);
}

/**
 * Why this path is never a project's to reset, or `null`.
 *
 * `protectedPaths` carries the exact files only the node knows about, such as the shared
 * security access log; everything else is a rule over the path itself.
 */
export function neverTouchReason(
  file: string,
  protectedPaths: ReadonlySet<string>,
  protectedPrefixes: readonly string[] = [],
): string | null {
  const directory = path.dirname(file);
  const name = path.basename(file);
  if (protectedPaths.has(file)) return 'node-protected';
  if (
    NEVER_TOUCH_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    protectedPrefixes.some((prefix) => prefix.length > 0 && file.startsWith(prefix))
  )
    return 'host-service-log';
  if (PM2_DAEMON_LOG.test(name)) return 'pm2-daemon-log';
  if (
    directory === SYSTEM_LOG_DIRECTORY &&
    [...NEVER_TOUCH_SYSTEM_LOGS].some((base) => rotatedFrom(name, base))
  )
    return 'system-log';
  if (
    directory === NGINX_LOG_DIRECTORY &&
    [...SHARED_NGINX_LOGS].some((base) => rotatedFrom(name, base))
  )
    return 'shared-nginx-log';
  return null;
}

export function isCanonicalAbsolute(file: string): boolean {
  return path.isAbsolute(file) && path.normalize(file) === file && !/[\r\n\0]/.test(file);
}

/**
 * Whether `file` lies strictly below one of `roots`, compared as normalised paths.
 * A root is a directory: `/var/log/nginx` admits `/var/log/nginx/a.log`, not `/var/log/nginx-x/a.log`.
 */
export function isBelowAnyRoot(file: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const relative = path.relative(root, file);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  });
}

/** Where a file may lie to be a candidate at all: the reason it may not, or `null`. */
export type LogScope = (file: string) => LogRefusalReason | null;

export function scopeBelow(...roots: string[]): LogScope {
  return (file) => (isBelowAnyRoot(file, roots) ? null : 'outside-allowed-roots');
}

/** A name that carries `domain` as a whole token: not glued to more name characters either side. */
function namesDomain(name: string, domain: string): boolean {
  const escaped = domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9.-])${escaped}(?![A-Za-z0-9-])`).test(name);
}

/**
 * Where an `extraLogs` nginx file may lie: under the deployment's state tree, or in the
 * shared nginx log directory when its name carries one of the project's own route domains.
 * Another vhost's file in that directory has no such name and is refused.
 */
export function scopeNginxExtra(stateRoot: string, domains: readonly string[]): LogScope {
  return (file) => {
    if (isBelowAnyRoot(file, [stateRoot])) return null;
    if (!isBelowAnyRoot(file, [NGINX_LOG_DIRECTORY])) return 'outside-allowed-roots';
    const name = path.basename(file);
    return domains.some((domain) => namesDomain(name, domain))
      ? null
      : 'foreign-vhost-log';
  };
}

/**
 * The one admission test for a log file: canonical absolute path, real parent directory,
 * a regular file that is not a symlink and has exactly one link.
 * A hard link is refused because truncating it would empty a file somebody else names.
 */
export async function inspectLogFile(file: string): Promise<LogFileInspection> {
  if (!isCanonicalAbsolute(file))
    return { status: 'refused', reason: 'path-not-canonical' };
  /* A parent that is not there leaves no file; one that cannot be resolved raises, as the file's own `lstat` does. */
  const parent = await orNullWhenAbsent(() => realpath(path.dirname(file)));
  if (parent === null) return { status: 'absent' };
  if (parent !== path.dirname(file))
    return { status: 'refused', reason: 'parent-is-symlink' };
  const metadata = await lstatOrNull(file);
  if (metadata === null) return { status: 'absent' };
  if (metadata.isSymbolicLink()) return { status: 'refused', reason: 'is-symlink' };
  if (!metadata.isFile()) return { status: 'refused', reason: 'not-regular-file' };
  if (metadata.nlink !== 1) return { status: 'refused', reason: 'hardlinked' };
  return {
    status: 'ok',
    facts: {
      path: file,
      dev: metadata.dev,
      ino: metadata.ino,
      uid: metadata.uid,
      gid: metadata.gid,
      mode: metadata.mode & 0o777,
      bytes: metadata.size,
    },
  };
}

const COMPRESSED_ROTATION_SUFFIX = '.gz';

/** The date pm2-logrotate puts after `__`: `2026-09-30`, or `2026-09-30_00-00-00` with a time. */
const ROTATION_DATE = /^\d{4}-\d{2}-\d{2}(?:[_T-][\w-]*)?$/;

/**
 * pm2-logrotate writes `<stem>__<date><ext>` beside the file it rotates, and
 * `<stem>__<date><ext>.gz` when its `compress` option is on. What follows `__` must be a
 * date, so another process's file (`api__v2-out.log` beside a combined `api.log`) is not
 * taken for a rotation.
 */
export function isPm2Rotation(name: string, active: string): boolean {
  const extension = path.extname(active);
  const stem = path.basename(active, extension);
  const prefix = `${stem}__`;
  const rotated = name.endsWith(COMPRESSED_ROTATION_SUFFIX)
    ? name.slice(0, -COMPRESSED_ROTATION_SUFFIX.length)
    : name;
  return (
    rotated.startsWith(prefix) &&
    rotated.endsWith(extension) &&
    ROTATION_DATE.test(rotated.slice(prefix.length, rotated.length - extension.length))
  );
}

/** A name of a per-commit log: `template`'s name with `{commit}` as 7 to 40 lowercase hex digits. */
export function isCommitGeneration(name: string, template: string): boolean {
  const [prefix = '', suffix = ''] = path.basename(template).split(COMMIT_PLACEHOLDER);
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
  return COMMIT.test(name.slice(prefix.length, name.length - suffix.length));
}

const COMMIT = /^[0-9a-f]{7,40}$/;

/** logrotate-style rotations: `<basename>.<anything>`. */
export function isSuffixRotation(name: string, active: string): boolean {
  const base = path.basename(active);
  return name.startsWith(`${base}.`) && name.length > base.length + 1;
}

/**
 * Names in the directory of `active` that its rotation rule claims.
 * The directory is read for names only and each name is matched by the exact rule; no
 * other entry is looked at, opened or reported.
 */
export async function rotationCandidates(
  active: string,
  rules: readonly ((name: string, active: string) => boolean)[],
): Promise<string[]> {
  const directory = path.dirname(active);
  const names = await readdir(directory).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  return names
    .filter(
      (name) =>
        name !== path.basename(active) && rules.some((rule) => rule(name, active)),
    )
    .sort()
    .map((name) => path.join(directory, name));
}
