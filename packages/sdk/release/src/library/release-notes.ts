import path from 'node:path';
import { z } from 'zod';
import { CodedError } from '../../../src/coded-error.ts';
import { readTextOrNull, statOrNull } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { isValidGithubRepositorySlug } from '../npm/contracts.ts';
import {
  type AsyncPublicChangelogRule,
  extractChangelogRelativeLinks,
  type PublicChangelogFinding,
  PublicChangelogFindingSchema,
  type PublicChangelogValidation,
  resolveChangelogRelativePath,
  rewriteChangelogRelativeLinks,
  validatePublicChangelogSection,
} from '../release/public-changelog.ts';
import type {
  PublicChangelogPolicy,
  PublicChangelogRelativeLink,
} from '../release/public-changelog-contract.ts';

/** GitHub Releases body size ceiling (bytes, UTF-8). */
export const GITHUB_RELEASE_MAX_BODY_BYTES = 125_000;

export const SignedReleaseAssetEntrySchema = z.strictObject({
  name: z.string().min(1),
  sha256: Sha256HexSchema.optional(),
  detail: z.string().min(1).optional(),
});
export type SignedReleaseAssetEntry = z.infer<typeof SignedReleaseAssetEntrySchema>;

export const SignedAssetsReleaseBlockSchema = z.strictObject({
  keyId: z.string().min(1),
  assets: z.array(SignedReleaseAssetEntrySchema).min(1),
  verifyCommand: z.string().min(1).optional(),
});
export type SignedAssetsReleaseBlock = z.infer<typeof SignedAssetsReleaseBlockSchema>;

export type RelativeLinkExistsCheck = (
  repoRelativePath: string,
) => Promise<boolean> | boolean;

export interface AssertChangelogRelativeLinksInput {
  readonly root: string;
  readonly markdown: string;
  readonly linkBaseDir?: string;
  readonly exists?: RelativeLinkExistsCheck;
}

export interface ValidatePublicChangelogFileInput {
  readonly root: string;
  readonly changelogPath: string;
  readonly version: string;
  readonly previousVersion?: string | null;
  readonly linkBaseDir?: string;
  readonly exists?: RelativeLinkExistsCheck;
  readonly policy?: PublicChangelogPolicy;
  readonly extraRules?: readonly AsyncPublicChangelogRule[];
}

export interface BuildLibraryReleaseNotesInput {
  readonly root: string;
  readonly changelogPath: string;
  readonly version: string;
  readonly tag: string;
  readonly repository: string;
  readonly previousVersion?: string | null;
  readonly previousTag?: string | null;
  readonly linkBaseDir?: string;
  readonly exists?: RelativeLinkExistsCheck;
  readonly policy?: PublicChangelogPolicy;
  readonly extraRules?: readonly AsyncPublicChangelogRule[];
  readonly installBlock?: string;
  readonly signedAssets?:
    | SignedAssetsReleaseBlock
    | (() => Promise<SignedAssetsReleaseBlock> | SignedAssetsReleaseBlock);
  readonly footerLines?: readonly string[];
  readonly maxBodyBytes?: number;
  readonly githubOrigin?: string;
  readonly onWarning?: (warning: PublicChangelogFinding) => void;
}

/**
 * Default repository-relative base directory for resolving relative links inside `changelogPath`.
 * Normalizes POSIX/Windows separators and maps repository-root `'.'` to `''`.
 */
export function defaultLinkBaseDir(changelogPath: string): string {
  const normalized = changelogPath.replaceAll('\\', '/').replace(/^\.\//, '');
  const dir = path.posix.dirname(normalized);
  return dir === '.' || dir === '/' ? '' : dir.replace(/^\/+/, '');
}

async function diskTargetExists(
  root: string,
  repoRelativePath: string,
): Promise<boolean> {
  const resolvedRoot = path.resolve(root);
  const candidate = path.resolve(resolvedRoot, repoRelativePath);
  if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    return false;
  }
  return (await statOrNull(candidate)) !== null;
}

async function inspectRelativeLinkTargets(input: {
  root: string;
  links: readonly PublicChangelogRelativeLink[];
  linkBaseDir: string;
  exists?: RelativeLinkExistsCheck;
}): Promise<PublicChangelogFinding[]> {
  const findings: PublicChangelogFinding[] = [];
  const checkExists: RelativeLinkExistsCheck =
    input.exists ?? ((relPath) => diskTargetExists(input.root, relPath));
  for (const link of input.links) {
    if (link.rootRelative) {
      findings.push({
        severity: 'error',
        code: 'invalid-relative-link',
        line: link.line,
        message: `root-relative link ${JSON.stringify(link.rawTarget)} is not allowed; use a path relative to the changelog`,
      });
      continue;
    }
    const resolved = resolveChangelogRelativePath(input.linkBaseDir, link.path);
    if (!resolved.ok) {
      findings.push({
        severity: 'error',
        code: 'invalid-relative-link',
        line: link.line,
        message: `relative link ${JSON.stringify(link.rawTarget)} escapes repository root from ${JSON.stringify(input.linkBaseDir || '.')}`,
      });
      continue;
    }
    const present = await checkExists(resolved.path);
    if (!present) {
      findings.push({
        severity: 'error',
        code: 'broken-relative-link',
        line: link.line,
        message: `relative link ${JSON.stringify(link.rawTarget)} resolves to missing repository path ${JSON.stringify(resolved.path)}`,
      });
    }
  }
  return findings;
}

/**
 * Verify every relative markdown link in `markdown` resolves inside `root` and exists on disk
 * (or in the caller-provided `exists` seam, such as a Git commit tree). Refuses root-relative
 * `/...` targets, `..` escapes, and missing paths.
 */
export async function assertChangelogRelativeLinksExist(
  input: AssertChangelogRelativeLinksInput,
): Promise<void> {
  const links = extractChangelogRelativeLinks(input.markdown);
  const findings = await inspectRelativeLinkTargets({
    root: input.root,
    links,
    linkBaseDir: input.linkBaseDir ?? '',
    ...(input.exists === undefined ? {} : { exists: input.exists }),
  });
  if (findings.length === 0) return;
  const hasBroken = findings.some((entry) => entry.code === 'broken-relative-link');
  const code = hasBroken ? 'broken-relative-link' : 'invalid-relative-link';
  const details = findings
    .map((entry) =>
      entry.line === undefined
        ? `${entry.code}: ${entry.message}`
        : `line ${entry.line}: ${entry.code}: ${entry.message}`,
    )
    .join('; ');
  throw new CodedError(code, `${code}: ${details}`);
}

/**
 * Read a repository changelog file, validate the `version` section against the public Keep a
 * Changelog 2.0.0 contract, check all relative links against disk or `exists`, and run optional
 * async `extraRules`.
 */
export async function validatePublicChangelogFile(
  input: ValidatePublicChangelogFileInput,
): Promise<PublicChangelogValidation> {
  const linkBaseDir = input.linkBaseDir ?? defaultLinkBaseDir(input.changelogPath);
  const fullPath = path.resolve(input.root, input.changelogPath);
  const markdown = await readTextOrNull(fullPath);
  if (markdown === null) {
    const missing: PublicChangelogFinding = {
      severity: 'error',
      code: 'missing-changelog-file',
      message: `changelog file ${JSON.stringify(input.changelogPath)} does not exist`,
    };
    return {
      ok: false,
      version: input.version,
      previousVersion: input.previousVersion ?? null,
      date: null,
      summary: null,
      hasBreaking: false,
      sectionBody: null,
      errors: [missing],
      warnings: [],
      findings: [missing],
      relativeLinks: [],
      context: null,
    };
  }

  const base = validatePublicChangelogSection({
    markdown,
    version: input.version,
    ...(input.previousVersion === undefined
      ? {}
      : { previousVersion: input.previousVersion }),
    linkBaseDir,
    ...(input.policy === undefined ? {} : { policy: input.policy }),
  });

  const mergedFindings: PublicChangelogFinding[] = [...base.findings];
  const existingKeys = new Set(
    mergedFindings.map((entry) => `${entry.code}:${entry.line ?? 0}:${entry.message}`),
  );
  const appendFinding = (finding: PublicChangelogFinding) => {
    const parsed = PublicChangelogFindingSchema.parse(finding);
    const key = `${parsed.code}:${parsed.line ?? 0}:${parsed.message}`;
    if (existingKeys.has(key)) return;
    existingKeys.add(key);
    mergedFindings.push(parsed);
  };

  if (base.sectionBody !== null && base.relativeLinks.length > 0) {
    const linkFindings = await inspectRelativeLinkTargets({
      root: input.root,
      links: base.relativeLinks,
      linkBaseDir,
      ...(input.exists === undefined ? {} : { exists: input.exists }),
    });
    for (const finding of linkFindings) appendFinding(finding);
  }

  if (base.context !== null && input.extraRules !== undefined) {
    for (const rule of input.extraRules) {
      const ruleFindings = await rule(base.context);
      for (const finding of ruleFindings) appendFinding(finding);
    }
  }

  const errors = mergedFindings.filter((entry) => entry.severity === 'error');
  const warnings = mergedFindings.filter((entry) => entry.severity === 'warning');
  return {
    ...base,
    ok: errors.length === 0,
    errors,
    warnings,
    findings: mergedFindings,
  };
}

function renderSignedAssetsBlock(block: SignedAssetsReleaseBlock): string {
  const lines: string[] = [`### Signed Assets (\`keyId: ${block.keyId}\`)`, ''];
  for (const asset of block.assets) {
    if (asset.sha256 !== undefined && asset.detail !== undefined) {
      lines.push(`- \`${asset.name}\` (SHA-256 \`${asset.sha256}\`), ${asset.detail}`);
    } else if (asset.sha256 !== undefined) {
      lines.push(`- \`${asset.name}\` (SHA-256 \`${asset.sha256}\`)`);
    } else if (asset.detail !== undefined) {
      lines.push(`- \`${asset.name}\` (${asset.detail})`);
    } else {
      lines.push(`- \`${asset.name}\``);
    }
  }
  if (block.verifyCommand !== undefined) {
    lines.push('', 'Verify signatures:', '', '```bash', block.verifyCommand, '```');
  }
  return lines.join('\n');
}

function renderInstallBlock(installBlock: string): string {
  const trimmed = installBlock.trim();
  if (trimmed.startsWith('### ')) return trimmed;
  return `### Install\n\n${trimmed}`;
}

function resolvePreviousTag(input: {
  tag: string;
  version: string;
  explicitPreviousTag?: string | null;
  resolvedPreviousVersion: string | null;
}): string | null {
  if (input.explicitPreviousTag === null) return null;
  if (input.explicitPreviousTag !== undefined) {
    const trimmed = input.explicitPreviousTag.trim();
    if (trimmed.length === 0 || /\s/.test(trimmed) || trimmed === input.tag) {
      throw new CodedError(
        'library-release-notes-invalid',
        `library-release-notes-invalid: previousTag must be a distinct non-empty tag (got ${JSON.stringify(input.explicitPreviousTag)})`,
      );
    }
    return trimmed;
  }
  if (
    input.resolvedPreviousVersion === null ||
    input.resolvedPreviousVersion === input.version
  ) {
    return null;
  }
  if (!input.tag.endsWith(input.version)) return null;
  const prefix = input.tag.slice(0, input.tag.length - input.version.length);
  const candidate = `${prefix}${input.resolvedPreviousVersion}`;
  return candidate === input.tag ? null : candidate;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function assembleWithByteLimit(input: {
  primaryBody: string;
  summary: string | null;
  changelogBlobUrl: string;
  normalizedChangelogPath: string;
  installSection: string | null;
  signedAssetsSection: string | null;
  footerSection: string | null;
  fullChangelogLine: string | null;
  maxBodyBytes: number;
}): string {
  const joinBlocks = (blocks: readonly (string | null)[]): string =>
    `${blocks.filter((block): block is string => block !== null && block.length > 0).join('\n\n')}\n`;

  const full = joinBlocks([
    input.primaryBody,
    input.installSection,
    input.signedAssetsSection,
    input.footerSection,
    input.fullChangelogLine,
  ]);
  if (utf8Bytes(full) <= input.maxBodyBytes) return full;

  const fallbackNotice = `Full release notes exceed the GitHub Release body limit (${input.maxBodyBytes} bytes). Read the complete notes in [\`${input.normalizedChangelogPath}\`](${input.changelogBlobUrl}).`;
  const candidates: readonly (readonly (string | null)[])[] = [
    [
      input.summary,
      fallbackNotice,
      input.installSection,
      input.signedAssetsSection,
      input.footerSection,
      input.fullChangelogLine,
    ],
    [input.summary, fallbackNotice, input.signedAssetsSection, input.fullChangelogLine],
    [input.summary, fallbackNotice, input.fullChangelogLine],
    [fallbackNotice, input.fullChangelogLine],
    [fallbackNotice],
  ];
  for (const blocks of candidates) {
    const rendered = joinBlocks(blocks);
    if (utf8Bytes(rendered) <= input.maxBodyBytes) return rendered;
  }
  throw new CodedError(
    'library-release-notes-invalid',
    `library-release-notes-invalid: maxBodyBytes (${input.maxBodyBytes}) is smaller than the minimal changelog link fallback`,
  );
}

/**
 * Validate a library changelog section fail-closed, rewrite its relative links to immutable
 * GitHub blob URLs pinned to `tag`, append optional Install / Signed Assets / footer / Full
 * Changelog blocks, and enforce the GitHub Release body size ceiling.
 */
export async function buildLibraryReleaseNotes(
  input: BuildLibraryReleaseNotesInput,
): Promise<string> {
  if (!isValidGithubRepositorySlug(input.repository)) {
    throw new CodedError(
      'library-release-notes-invalid',
      `library-release-notes-invalid: repository must be a valid GitHub owner/repo slug (got ${JSON.stringify(input.repository)})`,
    );
  }
  const tag = input.tag.trim();
  if (tag.length === 0 || /\s|\.\./.test(tag)) {
    throw new CodedError(
      'library-release-notes-invalid',
      `library-release-notes-invalid: tag must be a non-empty Git tag without whitespace or ".." (got ${JSON.stringify(input.tag)})`,
    );
  }
  const normalizedPathResolution = resolveChangelogRelativePath('', input.changelogPath);
  if (!normalizedPathResolution.ok) {
    throw new CodedError(
      'library-release-notes-invalid',
      `library-release-notes-invalid: changelogPath must be repository-relative (got ${JSON.stringify(input.changelogPath)})`,
    );
  }
  const normalizedChangelogPath = normalizedPathResolution.path;
  const maxBodyBytes = input.maxBodyBytes ?? GITHUB_RELEASE_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new CodedError(
      'library-release-notes-invalid',
      `library-release-notes-invalid: maxBodyBytes must be a positive integer (got ${String(input.maxBodyBytes)})`,
    );
  }
  const origin = (input.githubOrigin ?? 'https://github.com').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(origin)) {
    throw new CodedError(
      'library-release-notes-invalid',
      `library-release-notes-invalid: githubOrigin must be an http(s) origin (got ${JSON.stringify(input.githubOrigin)})`,
    );
  }

  const linkBaseDir = input.linkBaseDir ?? defaultLinkBaseDir(normalizedChangelogPath);
  const validation = await validatePublicChangelogFile({
    root: input.root,
    changelogPath: normalizedChangelogPath,
    version: input.version,
    ...(input.previousVersion === undefined
      ? {}
      : { previousVersion: input.previousVersion }),
    linkBaseDir,
    ...(input.exists === undefined ? {} : { exists: input.exists }),
    ...(input.policy === undefined ? {} : { policy: input.policy }),
    ...(input.extraRules === undefined ? {} : { extraRules: input.extraRules }),
  });

  if (input.onWarning !== undefined) {
    for (const warning of validation.warnings) input.onWarning(warning);
  }

  if (!validation.ok || validation.sectionBody === null) {
    const details = validation.errors
      .map((entry) =>
        entry.line === undefined
          ? `${entry.code}: ${entry.message}`
          : `line ${entry.line}: ${entry.code}: ${entry.message}`,
      )
      .join('; ');
    throw new CodedError(
      'library-release-notes-invalid',
      `library-release-notes-invalid: ${normalizedChangelogPath} (${input.version}) failed validation: ${details}`,
    );
  }

  let signedAssetsSection: string | null = null;
  if (input.signedAssets !== undefined) {
    const resolvedSignedAssets =
      typeof input.signedAssets === 'function'
        ? await input.signedAssets()
        : input.signedAssets;
    const parsedAssets = SignedAssetsReleaseBlockSchema.safeParse(resolvedSignedAssets);
    if (!parsedAssets.success) {
      throw new CodedError(
        'library-release-notes-invalid',
        `library-release-notes-invalid: signedAssets is invalid: ${parsedAssets.error.message}`,
      );
    }
    signedAssetsSection = renderSignedAssetsBlock(parsedAssets.data);
  }

  const rewrittenBody = rewriteChangelogRelativeLinks(validation.sectionBody, {
    repository: input.repository,
    ref: tag,
    linkBaseDir,
    githubOrigin: origin,
  });

  const installSection =
    input.installBlock !== undefined && input.installBlock.trim().length > 0
      ? renderInstallBlock(input.installBlock)
      : null;

  const footerEntries = (input.footerLines ?? [])
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const footerSection = footerEntries.length > 0 ? footerEntries.join('\n') : null;

  const prevTag = resolvePreviousTag({
    tag,
    version: input.version,
    ...(input.previousTag === undefined
      ? {}
      : { explicitPreviousTag: input.previousTag }),
    resolvedPreviousVersion: validation.previousVersion,
  });
  const fullChangelogLine =
    prevTag === null
      ? null
      : `**Full Changelog:** ${origin}/${input.repository}/compare/${prevTag}...${tag}`;

  const changelogBlobUrl = `${origin}/${input.repository}/blob/${tag}/${normalizedChangelogPath}`;
  return assembleWithByteLimit({
    primaryBody: rewrittenBody,
    summary: validation.summary,
    changelogBlobUrl,
    normalizedChangelogPath,
    installSection,
    signedAssetsSection,
    footerSection,
    fullChangelogLine,
    maxBodyBytes,
  });
}
