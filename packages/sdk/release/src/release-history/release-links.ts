import { isValidGithubRepositorySlug } from '../npm/contracts.ts';
import type { NodeReleaseRecord } from './contract.ts';

/** Strict `owner/repo` slug pattern for release-history contracts. */
export const REPOSITORY_SLUG_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Strict HTTPS URL pattern (no whitespace) for confirmed release-page URLs. */
export const HTTPS_RELEASE_URL_PATTERN = /^https:\/\/[^\s]+$/;

const MAX_REPOSITORY_LENGTH = 256;
const MAX_RELEASE_URL_LENGTH = 512;

/** Normalize a GitHub `owner/repo` slug, returning `null` for blank, malformed or traversal values. */
export function normalizeRepositorySlug(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REPOSITORY_LENGTH) return null;
  return isValidGithubRepositorySlug(trimmed) ? trimmed : null;
}

function isGithubActionsUrl(parsed: URL): boolean {
  if (parsed.hostname.toLowerCase() !== 'github.com') return false;
  const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0);
  return segments.length >= 3 && segments[2] === 'actions';
}

/**
 * Normalize a confirmed HTTPS URL of a release page.
 *
 * Refuses non-HTTPS schemes, embedded credentials, whitespace, oversized strings and GitHub
 * Actions workflow run URLs (which are CI evidence rather than a published release page).
 */
export function normalizeConfirmedReleaseUrl(
  value: string | null | undefined,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_RELEASE_URL_LENGTH ||
    /\s/.test(trimmed) ||
    !URL.canParse(trimmed)
  )
    return null;
  const parsed = new URL(trimmed);
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname.length === 0 ||
    parsed.username !== '' ||
    parsed.password !== ''
  )
    return null;
  if (isGithubActionsUrl(parsed)) return null;
  return trimmed;
}

/** Extract `owner/repo` from a confirmed `https://github.com/<owner>/<repo>/releases/tag/<tag>` URL. */
function repositoryFromGithubReleaseUrl(url: string | null | undefined): string | null {
  const normalized = normalizeConfirmedReleaseUrl(url);
  if (normalized === null) return null;
  const parsed = new URL(normalized);
  if (parsed.hostname.toLowerCase() !== 'github.com' || parsed.port !== '') return null;
  const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0);
  if (
    segments.length < 5 ||
    segments[2] !== 'releases' ||
    segments[3] !== 'tag' ||
    segments.slice(4).join('/').length === 0
  )
    return null;
  return normalizeRepositorySlug(`${segments[0]}/${segments[1]}`);
}

/** Whether a publication registry targets GitHub Releases. */
function isGithubPublicationRegistry(registry: string): boolean {
  return registry === 'github' || registry === 'github-release';
}

function hasWhitespaceOrControlChar(text: string): boolean {
  if (/\s/.test(text)) return true;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Build the canonical GitHub Release tag URL for a verified GitHub publication. */
function githubReleaseTagUrl(repository: string, tag: string): string | null {
  const repo = normalizeRepositorySlug(repository);
  const trimmedTag = tag.trim();
  if (repo === null || trimmedTag.length === 0 || hasWhitespaceOrControlChar(trimmedTag))
    return null;
  return normalizeConfirmedReleaseUrl(
    `https://github.com/${repo}/releases/tag/${encodeURIComponent(trimmedTag)}`,
  );
}

/** Resolve validated `repository` and confirmed `releaseUrl` without guessing unverified links. */
export function deriveReleaseLinks(input: {
  readonly kind: NodeReleaseRecord['kind'];
  readonly identity: NodeReleaseRecord['identity'];
  readonly outcome: NodeReleaseRecord['outcome'];
  readonly tag: string | null;
  readonly repository: string | null | undefined;
  readonly releaseUrl: string | null | undefined;
}): { readonly repository: string | null; readonly releaseUrl: string | null } {
  const confirmedUrl = normalizeConfirmedReleaseUrl(input.releaseUrl);
  const repository =
    normalizeRepositorySlug(input.repository) ??
    repositoryFromGithubReleaseUrl(confirmedUrl);
  const releaseUrl =
    confirmedUrl ??
    (input.kind === 'publication' &&
    'registry' in input.identity &&
    isGithubPublicationRegistry(input.identity.registry) &&
    input.outcome === 'verified' &&
    repository !== null &&
    input.tag !== null
      ? githubReleaseTagUrl(repository, input.tag)
      : null);
  return { repository, releaseUrl };
}

/** Enrich a release record with mutually derivable `repository` / `releaseUrl` without fabricating missing ones. */
export function withDerivedReleaseLinks<
  T extends Pick<
    NodeReleaseRecord,
    'kind' | 'identity' | 'outcome' | 'tag' | 'repository' | 'releaseUrl'
  >,
>(record: T): T {
  const derived = deriveReleaseLinks({
    kind: record.kind,
    identity: record.identity,
    outcome: record.outcome,
    tag: record.tag,
    repository: record.repository,
    releaseUrl: record.releaseUrl,
  });
  if (
    record.repository === undefined &&
    record.releaseUrl === undefined &&
    derived.repository === null &&
    derived.releaseUrl === null
  )
    return record;
  if (
    record.repository === derived.repository &&
    record.releaseUrl === derived.releaseUrl
  )
    return record;
  return {
    ...record,
    repository: derived.repository,
    releaseUrl: derived.releaseUrl,
  };
}
