import { readFile } from 'node:fs/promises';
import { CodedError } from '../../src/coded-error.ts';
import { isMissing } from '../../src/fs-presence.ts';

/** Synthetic placeholder usernames allowed in documentation, fixtures and tests. */
const SYNTHETIC_HOME_NAMES: ReadonlySet<string> = new Set([
  'admin',
  'agent',
  'alice',
  'app',
  'appuser',
  'bar',
  'bob',
  'build',
  'builder',
  'bun',
  'charlie',
  'ci',
  'codespace',
  'demo',
  'deploy',
  'deployer',
  'dev',
  'developer',
  'docker',
  'ec2-user',
  'example',
  'example-user',
  'fixture-user',
  'foo',
  'gitpod',
  'guest',
  'login',
  'nobody',
  'node',
  'nginx',
  'operator',
  'owner',
  'placeholder',
  'postgres',
  'redis',
  'runner',
  'sample',
  'service',
  'someone',
  'test',
  'tester',
  'ubuntu',
  'user',
  'username',
  'vscode',
  'www-data',
  'your-user',
  'your_user',
]);

/** Common subdirectories under Linux `/home` that distinguish real home paths from web/API routes. */
const LINUX_HOME_SUBDIRS: ReadonlySet<string> = new Set([
  'app',
  'apps',
  'backups',
  'bin',
  'certs',
  'code',
  'data',
  'desktop',
  'dev',
  'documents',
  'downloads',
  'home',
  'keys',
  'library',
  'logs',
  'media',
  'music',
  'notes',
  'opt',
  'pictures',
  'private',
  'project',
  'projects',
  'repo',
  'repos',
  'scripts',
  'secrets',
  'sites',
  'src',
  'srv',
  'stitchdevkit',
  'stitchkit',
  'stitchmux',
  'stitchwire',
  'tmp',
  'tools',
  'var',
  'vault',
  'videos',
  'work',
  'workspace',
  'workspaces',
]);

export interface ParsedPrivateNames {
  readonly words: readonly string[];
  readonly prefixes: readonly string[];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** Code-unit ranges of HTTP(S) URL pathnames so `/home/...` or `/Users/...` URL routes are skipped. */
function httpUrlPathnameRanges(line: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const token of line.matchAll(/https?:\/\/[^\s"'<>`]+/giu)) {
    if (hasControlCharacter(token[0]) || !URL.canParse(token[0])) continue;
    const parsed = token[0].match(/^https?:\/\/[^/?#]+(\/[^?#]*)/iu);
    const pathname = parsed?.[1];
    if (pathname === undefined || token.index === undefined) continue;
    const start = token.index + token[0].indexOf(pathname);
    ranges.push({ start, end: start + pathname.length });
  }
  return ranges;
}

function insideRanges(
  index: number,
  ranges: readonly { start: number; end: number }[],
): boolean {
  return ranges.some((range) => index >= range.start && index < range.end);
}

function isSyntheticHomeName(login: string): boolean {
  return SYNTHETIC_HOME_NAMES.has(login.toLowerCase());
}

function isLinuxHomeSubdir(subdir: string): boolean {
  if (subdir.startsWith('.') && subdir.length > 1) return true;
  return LINUX_HOME_SUBDIRS.has(subdir.toLowerCase());
}

/** Inline or line-above exemption comment for deliberate synthetic `owner-home-path` fixtures. */
export const OWNER_HOME_PATH_EXEMPTION = /(?:^|[\s;])\/\/\s*owner-home-path\s*:\s*\S/;
export const OWNER_HOME_PATH_EXEMPTION_ONLY_LINE = /^\s*\/\/\s*owner-home-path\s*:\s*\S/;

/**
 * Find the first real OS home path on a single line (macOS `/Users`, Windows `C:\Users`,
 * `file:///home`, or Linux `/home` with a home subdirectory), ignoring synthetic placeholder
 * names, HTTP(S) URL pathnames, and web/API routes under `/home`.
 */
export function findOwnerHomePathInLine(line: string): string | null {
  const urlRanges = httpUrlPathnameRanges(line);

  for (const match of line.matchAll(
    /(?:^|[\s(`"'=:,]|file:\/\/)(\/Users\/([A-Za-z0-9._-]+)\/[^\s`"')>,;]*)/g,
  )) {
    const full = match[1];
    const login = match[2];
    if (full === undefined || login === undefined || match.index === undefined) continue;
    const pathStart = match.index + match[0].indexOf(full);
    if (insideRanges(pathStart, urlRanges)) continue;
    if (!isSyntheticHomeName(login)) return full;
  }

  for (const match of line.matchAll(
    /(?:^|[\s(`"'=:,])([A-Za-z]:\\{1,2}Users\\{1,2}([A-Za-z0-9._-]+)\\{1,2}[^\s`"')>,;]*)/g,
  )) {
    const full = match[1];
    const login = match[2];
    if (full === undefined || login === undefined) continue;
    if (!isSyntheticHomeName(login)) return full;
  }

  for (const match of line.matchAll(
    /file:\/\/(\/home\/([A-Za-z0-9._-]+)\/[^\s`"')>,;]*)/g,
  )) {
    const full = match[1];
    const login = match[2];
    if (full === undefined || login === undefined) continue;
    if (!isSyntheticHomeName(login)) return full;
  }

  for (const match of line.matchAll(
    /(?:^|[\s(`"'=:,])(\/home\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:\/[^\s`"')>,;]*)?)/g,
  )) {
    const full = match[1];
    const login = match[2];
    const subdir = match[3];
    if (
      full === undefined ||
      login === undefined ||
      subdir === undefined ||
      match.index === undefined
    )
      continue;
    const pathStart = match.index + match[0].indexOf(full);
    if (insideRanges(pathStart, urlRanges)) continue;
    if (!isSyntheticHomeName(login) && isLinuxHomeSubdir(subdir)) return full;
  }

  return null;
}

/**
 * Parse a private-names dictionary file.
 * - Blank lines and `# ...` comments are ignored.
 * - `prefix:<literal>` entries match case-insensitively as substrings/prefixes (for LAN subnets,
 *   paths, and hostnames with suffixes).
 * - Bare lines match case-insensitively as whole words (Unicode-aware word boundaries).
 */
export function parsePrivateNamesFile(content: string): ParsedPrivateNames {
  const words = new Set<string>();
  const prefixes = new Set<string>();
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('prefix:')) {
      const value = trimmed.slice('prefix:'.length).trim();
      if (value.length === 0) {
        throw new CodedError(
          'owner-leaks-invalid-private-names',
          `owner-leaks-invalid-private-names: line ${index + 1} declares an empty prefix: entry`,
        );
      }
      prefixes.add(value);
      continue;
    }
    words.add(trimmed);
  }
  return {
    words: [...words],
    prefixes: [...prefixes],
  };
}

export function compilePrivateNamesMatcher(
  parsed: ParsedPrivateNames,
): (line: string) => string | null {
  const wordRegex =
    parsed.words.length === 0
      ? null
      : new RegExp(
          `(?<![\\p{L}\\d_-])(?:${parsed.words.map(escapeRegExp).join('|')})(?![\\p{L}\\d_-])`,
          'iu',
        );
  const prefixRegex =
    parsed.prefixes.length === 0
      ? null
      : new RegExp(`(?:${parsed.prefixes.map(escapeRegExp).join('|')})`, 'iu');
  if (wordRegex === null && prefixRegex === null) return () => null;
  return (line: string): string | null => {
    const wordHit = wordRegex?.exec(line);
    if (wordHit !== null && wordHit !== undefined) return wordHit[0];
    const prefixHit = prefixRegex?.exec(line);
    if (prefixHit !== null && prefixHit !== undefined) return prefixHit[0];
    return null;
  };
}

export async function loadPrivateNamesFile(
  filePath: string,
): Promise<ParsedPrivateNames> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissing(error)) {
      throw new CodedError(
        'private-names-file-missing',
        `private-names-file-missing: private names file does not exist: ${filePath}`,
        { cause: error },
      );
    }
    throw new CodedError(
      'private-names-file-unreadable',
      `private-names-file-unreadable: cannot read private names file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return parsePrivateNamesFile(raw);
}
