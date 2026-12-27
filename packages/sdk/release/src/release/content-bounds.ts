import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { REPOSITORY_CONTENT_MAX_BYTES } from '../engine/command.ts';
import { readChangelogSections } from './changelog.ts';
import {
  MULTIPLE_SUMMARY_PARAGRAPHS_MESSAGE,
  splitLeadingChangelogSummary,
  validateChangelogSummary,
} from './changelog-summary.ts';
import {
  assertReleaseContentNotes,
  RELEASE_CONTENT_MAX_BYTES,
  RELEASE_NOTES_MAX_CHARS,
  type ReleaseUnitContent,
  StrictReleaseContentSchema,
} from './content-contract.ts';
import type { ReleaseUnit } from './unit-contract.ts';

export const ReleasePassportIdentitySchema = z.object({
  identity: z.object({
    repositoryId: PassportRepositoryIdentitySchema.shape.repositoryId,
  }),
});

/** Valid 40-hex placeholder SHA used only to check byte bounds before the version commit exists. */
const PRE_COMMIT_SHA = '0'.repeat(40);
const FALLBACK_REPOSITORY_ID = 'example/repository';

function releaseSourceFileIdentity(file: string, bytes: string) {
  return {
    path: file,
    sha256: sha256Hex(bytes),
    bytes: Buffer.byteLength(bytes),
  };
}

export function buildReleaseUnitContent(input: {
  unit: ReleaseUnit;
  version: string;
  manifestText: string;
  changelogText: string;
}): ReleaseUnitContent {
  const section = readChangelogSections(input.changelogText).find(
    (entry) => entry.version === input.version,
  );
  const notes: ReleaseUnitContent['notes'] =
    section === undefined
      ? { status: 'not-declared' }
      : section.notes === ''
        ? { status: 'empty' }
        : { status: 'declared', text: section.notes };
  const validatedSummary =
    section?.summary === undefined || section.summary === null
      ? null
      : validateChangelogSummary(section.summary);
  return {
    unit: input.unit,
    version: input.version,
    manifest: releaseSourceFileIdentity(input.unit.manifest, input.manifestText),
    changelog: releaseSourceFileIdentity(input.unit.changelog, input.changelogText),
    ...(validatedSummary?.status === 'valid' ? { summary: validatedSummary.text } : {}),
    notes,
  };
}

async function gitShowAtCommit(
  repositoryRoot: string,
  sha: string,
  file: string,
): Promise<{ found: true; text: string } | { found: false; stderr: string }> {
  const result = await runFiniteCommand({
    argv: ['git', 'show', `${GitShaSchema.parse(sha)}:${file}`],
    cwd: repositoryRoot,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    timeoutMs: 8_000,
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES } },
  });
  if (result.exitCode !== 0) {
    return { found: false, stderr: commandText(result, 'stderr', { trim: true }) };
  }
  return { found: true, text: commandText(result, 'stdout', { trim: false }) };
}

async function committedRepositoryId(
  repositoryRoot: string,
  headSha: string,
): Promise<string> {
  const passport = await gitShowAtCommit(repositoryRoot, headSha, '.passport.json');
  if (!passport.found) return FALLBACK_REPOSITORY_ID;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(passport.text);
  } catch (cause) {
    throw new Error(
      `release-content-passport-invalid: .passport.json at ${headSha.slice(0, 12)} is not valid JSON (${cause instanceof Error ? cause.message : String(cause)}). No version, commit or tag was written.`,
      { cause },
    );
  }
  const parsed = ReleasePassportIdentitySchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error(
      `release-content-passport-invalid: .passport.json at ${headSha.slice(0, 12)} has an invalid identity.repositoryId (${parsed.error.issues.map((issue) => issue.message).join('; ')}). No version, commit or tag was written.`,
    );
  }
  return parsed.data.identity.repositoryId;
}

/**
 * Verify that the release notes and serialized release content fit `ReleaseContentSchema`
 * before writing files, creating a version commit or tagging a release.
 */
export async function assertProductReleaseContentFits(input: {
  repositoryRoot: string;
  headSha: string;
  unit: ReleaseUnit;
  version: string;
  manifestText: string;
  changelogText: string;
}): Promise<void> {
  const unitContent = buildReleaseUnitContent(input);
  if (
    unitContent.notes.status === 'declared' &&
    unitContent.notes.text.length > RELEASE_NOTES_MAX_CHARS
  ) {
    throw new Error(
      `release-content-notes-too-long: ${input.unit.changelog} section ${input.version} has ${unitContent.notes.text.length} characters (limit ${RELEASE_NOTES_MAX_CHARS}). Shorten the changelog section before releasing; no version, commit or tag was written.`,
    );
  }
  const payload = {
    status: 'declared',
    schema: 'release-content/v1',
    repositoryId: await committedRepositoryId(input.repositoryRoot, input.headSha),
    sha: PRE_COMMIT_SHA,
    units: [unitContent],
  };
  const byteLength = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
  if (byteLength > RELEASE_CONTENT_MAX_BYTES) {
    throw new Error(
      `release-content-too-large: ${input.unit.changelog} section ${input.version} produces ${byteLength} UTF-8 bytes of release content (limit ${RELEASE_CONTENT_MAX_BYTES}). Shorten the changelog section before releasing; no version, commit or tag was written.`,
    );
  }
  const parsed = StrictReleaseContentSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      `release-content-invalid: ${input.unit.changelog} section ${input.version} does not satisfy ReleaseContentSchema (${parsed.error.issues.map((issue) => issue.message).join('; ')}). No version, commit or tag was written.`,
    );
  }
  assertReleaseContentNotes(parsed.data);
  if (
    unitContent.notes.status === 'declared' &&
    (input.unit.summaryPolicy ?? 'required') === 'required' &&
    splitLeadingChangelogSummary(unitContent.notes.text).hasExtraLeadingParagraph
  ) {
    throw new CodedError(
      'release-content-summary-invalid',
      `release-content-summary-invalid: ${input.unit.id} ${input.version}: ${MULTIPLE_SUMMARY_PARAGRAPHS_MESSAGE}. No version, commit or tag was written.`,
    );
  }
}

/** Check committed manifest + changelog bounds at `headSha` before creating the first tag. */
export async function assertCommittedReleaseContentFits(input: {
  repositoryRoot: string;
  headSha: string;
  unit: ReleaseUnit;
  version: string;
}): Promise<void> {
  const [manifest, changelog] = await Promise.all([
    gitShowAtCommit(input.repositoryRoot, input.headSha, input.unit.manifest),
    gitShowAtCommit(input.repositoryRoot, input.headSha, input.unit.changelog),
  ]);
  if (!manifest.found) {
    throw new Error(
      `release-content-source-unavailable: ${input.unit.manifest} at ${input.headSha.slice(0, 12)}: ${manifest.stderr}. No version, commit or tag was written.`,
    );
  }
  if (!changelog.found) {
    throw new Error(
      `release-content-source-unavailable: ${input.unit.changelog} at ${input.headSha.slice(0, 12)}: ${changelog.stderr}. No version, commit or tag was written.`,
    );
  }
  await assertProductReleaseContentFits({
    repositoryRoot: input.repositoryRoot,
    headSha: input.headSha,
    unit: input.unit,
    version: input.version,
    manifestText: manifest.text,
    changelogText: changelog.text,
  });
}
