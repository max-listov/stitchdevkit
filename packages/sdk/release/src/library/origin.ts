import { isValidGithubRepositorySlug } from '../npm/contracts.ts';
import type { ReleaseContext } from './commands.ts';

const SCP_GITHUB_REMOTE_PATTERN =
  /^([^@:/\s]+)@github\.com:\/?([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;
const SCP_GENERIC_REMOTE_PATTERN = /^([^@/\s]+)@([^:/\s]+):(.+)$/;
const ALLOWED_GITHUB_PROTOCOLS = new Set(['https:', 'ssh:']);

/**
 * Parse a GitHub `owner/repo` slug from a git remote URL, or return `null` when the remote is not
 * an authenticated GitHub repository URL (`https:` or `ssh:` on standard ports, no foreign host,
 * local filesystem path, query/fragment, double slashes, or traversal segments).
 */
export function parseGithubRemoteRepository(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (trimmed === '') return null;
  const scpMatch = SCP_GITHUB_REMOTE_PATTERN.exec(trimmed);
  if (scpMatch !== null) {
    const candidate = scpMatch[2] ?? '';
    return isValidGithubRepositorySlug(candidate) ? candidate : null;
  }
  if (!URL.canParse(trimmed)) return null;
  const parsed = new URL(trimmed);
  if (!ALLOWED_GITHUB_PROTOCOLS.has(parsed.protocol)) return null;
  if (parsed.hostname.toLowerCase() !== 'github.com') return null;
  if (parsed.protocol === 'https:' && parsed.port !== '') return null;
  if (parsed.protocol === 'ssh:' && parsed.port !== '' && parsed.port !== '22')
    return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  if (parsed.pathname.includes('//')) return null;
  const normalizedPath = parsed.pathname
    .replace(/^\//, '')
    .replace(/\/$/, '')
    .replace(/\.git$/i, '');
  if (normalizedPath.split('/').length !== 2) return null;
  return isValidGithubRepositorySlug(normalizedPath) ? normalizedPath : null;
}

/** Strip credentials, query strings and fragments from a remote URL before placing it in a refusal. */
export function redactRemoteUrl(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  const scpMatch = SCP_GENERIC_REMOTE_PATTERN.exec(trimmed);
  if (scpMatch !== null) {
    const user = scpMatch[1] ?? '';
    const host = scpMatch[2] ?? '';
    const remotePath = (scpMatch[3] ?? '').replace(/[?#].*$/, '');
    const safeUser = user === 'git' ? 'git' : '[redacted]';
    return `${safeUser}@${host}:${remotePath}`;
  }
  if (URL.canParse(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.host !== '') return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    return `${parsed.protocol}${parsed.pathname}`;
  }
  return trimmed.replace(/[?#].*$/, '');
}

/**
 * Verify that every push URL configured for `origin` points to the declared GitHub repository
 * before any network `git push` runs. Refuses missing remotes, foreign hosts, foreign repos,
 * local filesystem paths, non-standard ports, unauthenticated `git:` URLs, and extra push URLs
 * with `release-origin-mismatch`.
 */
export async function assertOriginMatchesRepository(
  context: ReleaseContext,
  repository: string,
): Promise<void> {
  const result = await context.commands.capture([
    'git',
    'remote',
    'get-url',
    '--push',
    '--all',
    'origin',
  ]);
  const urls = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (result.exitCode !== 0 || urls.length === 0)
    throw new Error(
      `release-origin-mismatch: origin remote is missing or unreadable (expected ${repository}): ${result.stderr || 'no push URL configured'}`,
    );
  const expected = repository.toLowerCase();
  for (const url of urls) {
    const resolved = parseGithubRemoteRepository(url);
    if (resolved === null || resolved.toLowerCase() !== expected)
      throw new Error(
        `release-origin-mismatch: origin push URL ${redactRemoteUrl(url)} does not match declared repository ${repository}`,
      );
  }
}
