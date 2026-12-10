import type {
  RelativePathResolution,
  RewriteChangelogRelativeLinksOptions,
} from './public-changelog-contract.ts';
import {
  classifyRelativeTarget,
  isValidGithubSlug,
  scanMarkdownLinksOnLine,
} from './public-changelog-links.ts';

/** Validate rewrite options and return normalized `{ origin, ref, baseDir }`. */
export function normalizeRewriteOptions(options: RewriteChangelogRelativeLinksOptions): {
  origin: string;
  ref: string;
  baseDir: string;
} {
  if (!isValidGithubSlug(options.repository)) {
    throw new Error(
      `changelog-relative-link-invalid: repository must be a valid GitHub owner/repo slug (got ${JSON.stringify(options.repository)})`,
    );
  }
  const ref = options.ref.trim();
  if (ref.length === 0 || /\s|\.\./.test(ref)) {
    throw new Error(
      `changelog-relative-link-invalid: ref must be a non-empty Git ref without whitespace or ".." (got ${JSON.stringify(options.ref)})`,
    );
  }
  const origin = (options.githubOrigin ?? 'https://github.com').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(origin)) {
    throw new Error(
      `changelog-relative-link-invalid: githubOrigin must be an http(s) origin (got ${JSON.stringify(options.githubOrigin)})`,
    );
  }
  return { origin, ref, baseDir: options.linkBaseDir ?? '' };
}

/** Rewrite relative markdown links on a single prose line into pinned GitHub blob URLs. */
export function rewriteProseLineRelativeLinks(input: {
  rawLine: string;
  maskedLine: string;
  lineNumber: number;
  repository: string;
  origin: string;
  ref: string;
  baseDir: string;
  resolvePath: (baseDir: string, targetPath: string) => RelativePathResolution;
}): string {
  const hasCr = input.rawLine.endsWith('\r');
  const line = hasCr ? input.rawLine.slice(0, -1) : input.rawLine;
  const links = scanMarkdownLinksOnLine(input.maskedLine, input.lineNumber);
  if (links.length === 0) return input.rawLine;
  let out = '';
  let cursor = 0;
  for (const link of links) {
    const classified = classifyRelativeTarget(link.rawTarget);
    if (classified === null) continue;
    if (classified.rootRelative) {
      throw new Error(
        `changelog-relative-link-invalid: line ${link.line}: root-relative link ${JSON.stringify(link.rawTarget)} is not allowed; use a path relative to the changelog`,
      );
    }
    const resolved = input.resolvePath(input.baseDir, classified.path);
    if (!resolved.ok) {
      throw new Error(
        `changelog-relative-link-invalid: line ${link.line}: relative link ${JSON.stringify(link.rawTarget)} escapes repository root from ${JSON.stringify(input.baseDir || '.')}`,
      );
    }
    const encodedPath = resolved.path.replaceAll(' ', '%20');
    const replacement = `${input.origin}/${input.repository}/blob/${input.ref}/${encodedPath}${classified.query}${classified.anchor}`;
    out += line.slice(cursor, link.rawDestinationStart);
    out += replacement;
    cursor = link.rawDestinationEnd;
  }
  out += line.slice(cursor);
  return hasCr ? `${out}\r` : out;
}
