import { z } from 'zod';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ProductVersionSchema } from '../product/product-version.ts';
import {
  CHANGELOG_SUMMARY_MAX_CHARS,
  CHANGELOG_SUMMARY_MIN_CHARS,
  extractChangelogSummary,
  type ReleaseSummaryPolicy,
  validateChangelogSummary,
} from './changelog-summary.ts';
import {
  RecordedReleaseUnitSchema,
  ReleaseRelativeFileSchema,
  ReleaseUnitSchema,
  StrictRecordedReleaseUnitSchema,
} from './unit-contract.ts';

/** Maximum characters in one unit's declared release notes (`ReleaseUnitContentSchema`). */
export const RELEASE_NOTES_MAX_CHARS = 32_768;

/** Maximum serialized UTF-8 byte length of a `ReleaseContentSchema` payload. */
export const RELEASE_CONTENT_MAX_BYTES = 65_536;

const SourceFileShape = {
  path: ReleaseRelativeFileSchema,
  sha256: Sha256HexSchema,
  bytes: z.number().int().nonnegative(),
};
const SourceFileSchema = z.object(SourceFileShape);
const StrictSourceFileSchema = z.strictObject(SourceFileShape);

const DeclaredNotesShape = {
  status: z.literal('declared'),
  text: z.string().trim().min(1).max(RELEASE_NOTES_MAX_CHARS),
};
const EmptyNotesShape = { status: z.literal('empty') };
const NotDeclaredNotesShape = { status: z.literal('not-declared') };

const ReleaseUnitContentCommonShape = {
  version: ProductVersionSchema,
  /**
   * Leading plain-text summary paragraph (10–160 characters) extracted from the version's
   * changelog section. Optional so historical recorded release content remains readable.
   */
  summary: z
    .string()
    .min(CHANGELOG_SUMMARY_MIN_CHARS)
    .max(CHANGELOG_SUMMARY_MAX_CHARS)
    .optional(),
};

function refineReleaseUnitContent(
  content: {
    unit: { manifest: string; changelog: string };
    manifest: { path: string };
    changelog: { path: string };
  },
  context: z.RefinementCtx,
): void {
  if (
    content.manifest.path !== content.unit.manifest ||
    content.changelog.path !== content.unit.changelog
  )
    context.addIssue({
      code: 'custom',
      message: 'release content files must match the declared unit',
    });
}

export const ReleaseUnitContentSchema = z
  .object({
    ...ReleaseUnitContentCommonShape,
    unit: RecordedReleaseUnitSchema,
    manifest: SourceFileSchema,
    changelog: SourceFileSchema,
    notes: z.discriminatedUnion('status', [
      z.object(DeclaredNotesShape),
      z.object(EmptyNotesShape),
      z.object(NotDeclaredNotesShape),
    ]),
  })
  .superRefine(refineReleaseUnitContent);

const StrictReleaseUnitContentSchema = z
  .strictObject({
    ...ReleaseUnitContentCommonShape,
    unit: StrictRecordedReleaseUnitSchema,
    manifest: StrictSourceFileSchema,
    changelog: StrictSourceFileSchema,
    notes: z.discriminatedUnion('status', [
      z.strictObject(DeclaredNotesShape),
      z.strictObject(EmptyNotesShape),
      z.strictObject(NotDeclaredNotesShape),
    ]),
  })
  .superRefine(refineReleaseUnitContent);

const UnavailableReleaseContentShape = {
  status: z.literal('unavailable'),
  reason: z.enum([
    'release-unit-not-declared',
    'source-not-captured',
    'producer-not-declared',
    'source-unavailable',
  ]),
};

function refineDeclaredReleaseContent(
  content: { units: ReadonlyArray<{ unit: { id: string } }> },
  context: z.RefinementCtx,
): void {
  if (new Set(content.units.map((entry) => entry.unit.id)).size !== content.units.length)
    context.addIssue({
      code: 'custom',
      message: 'release content units must be unique',
    });
}

function fitsReleaseContentBytes(value: unknown): boolean {
  return (
    new TextEncoder().encode(JSON.stringify(value)).byteLength <=
    RELEASE_CONTENT_MAX_BYTES
  );
}

/** Source description and runtime artifact evidence answer different questions. */
export const ReleaseContentSchema = z
  .discriminatedUnion('status', [
    z.object(UnavailableReleaseContentShape),
    z
      .object({
        status: z.literal('declared'),
        schema: z.literal('release-content/v1'),
        repositoryId: PassportRepositoryIdentitySchema.shape.repositoryId,
        sha: GitShaSchema,
        units: z.array(ReleaseUnitContentSchema).min(1).max(32),
      })
      .superRefine(refineDeclaredReleaseContent),
  ])
  .refine(fitsReleaseContentBytes, {
    error: 'release content exceeds its journal/command bound',
  });
export type ReleaseContent = z.infer<typeof ReleaseContentSchema>;

/** Strict producer-side release content contract enforced when constructing/writing content. */
export const StrictReleaseContentSchema = z
  .discriminatedUnion('status', [
    z.strictObject(UnavailableReleaseContentShape),
    z
      .strictObject({
        status: z.literal('declared'),
        schema: z.literal('release-content/v1'),
        repositoryId: PassportRepositoryIdentitySchema.shape.repositoryId,
        sha: GitShaSchema,
        units: z.array(StrictReleaseUnitContentSchema).min(1).max(32),
      })
      .superRefine(refineDeclaredReleaseContent),
  ])
  .refine(fitsReleaseContentBytes, {
    error: 'release content exceeds its journal/command bound',
  });

/** What a run says about its content when no source description was captured for it. */
export function sourceNotCaptured(): ReleaseContent {
  return { status: 'unavailable', reason: 'source-not-captured' };
}

/** What an observer says about the content of a publication whose producer declared none. */
export function producerNotDeclared(): ReleaseContent {
  return { status: 'unavailable', reason: 'producer-not-declared' };
}

/** One source declaration per owner; no consumer-side repository/path table. */
export const ReleaseContentDeclarationSchema = z
  .strictObject({
    units: z.array(ReleaseUnitSchema).min(1).max(32),
  })
  .refine(
    (value) => new Set(value.units.map((unit) => unit.id)).size === value.units.length,
    {
      error: 'release content declaration units must be unique',
    },
  );
export type ReleaseContentDeclaration = z.infer<typeof ReleaseContentDeclarationSchema>;
export type ReleaseUnitContent = z.infer<typeof ReleaseUnitContentSchema>;

export function assertReleaseContentIdentity(
  content: ReleaseContent,
  expected: { sha: string; version?: string; unitId?: string; repositoryId?: string },
): void {
  if (content.status === 'unavailable') return;
  const units =
    expected.unitId === undefined
      ? content.units
      : content.units.filter((entry) => entry.unit.id === expected.unitId);
  if (
    content.sha !== expected.sha ||
    units.length === 0 ||
    (expected.repositoryId !== undefined &&
      content.repositoryId !== expected.repositoryId) ||
    (expected.version !== undefined &&
      !units.some((entry) => entry.version === expected.version))
  )
    throw new Error('release-content-identity-mismatch');
}

export function assertReleaseContentNotes(
  content: ReleaseContent,
  options?: { summaryPolicy?: ReleaseSummaryPolicy },
): void {
  if (content.status !== 'declared') return;
  for (const entry of content.units) {
    if (entry.notes.status !== 'declared') {
      const changelog = entry.unit.changelog;
      throw new Error(
        entry.notes.status === 'empty'
          ? `release-content-notes-not-declared: ${entry.unit.id} ${entry.version}: "## ${entry.version}" in ${changelog} holds no notes; describe the release under it`
          : `release-content-notes-not-declared: ${entry.unit.id} ${entry.version}: ${changelog} has no "## ${entry.version}" section; the release carries ${entry.version}, so its notes go under "## ${entry.version}" (a version the manifest names before it has a tag is released as named, and "## Unreleased" is not read)`,
      );
    }
    const policy = options?.summaryPolicy ?? entry.unit.summaryPolicy ?? 'required';
    const rawSummary = extractChangelogSummary(entry.notes.text);
    if (rawSummary !== null) {
      const validated = validateChangelogSummary(rawSummary);
      if (validated.status === 'invalid') {
        throw new Error(
          `release-content-summary-invalid: ${entry.unit.id} ${entry.version}: ${validated.code}: ${validated.message}`,
        );
      }
      if (entry.summary !== undefined && entry.summary !== validated.text) {
        throw new Error(
          `release-content-summary-mismatch: ${entry.unit.id} ${entry.version}: recorded summary differs from changelog intro paragraph`,
        );
      }
      continue;
    }
    if (entry.summary !== undefined) {
      throw new Error(
        `release-content-summary-mismatch: ${entry.unit.id} ${entry.version}: recorded summary has no matching intro paragraph in changelog notes`,
      );
    }
    if (policy === 'required') {
      throw new Error(
        `release-content-summary-missing: ${entry.unit.id} ${entry.version}: add a plain-text summary paragraph (${CHANGELOG_SUMMARY_MIN_CHARS}–${CHANGELOG_SUMMARY_MAX_CHARS} characters) directly under ## ${entry.version} before headings or bullet lists (or set unit.summaryPolicy to 'optional')`,
      );
    }
  }
}
