import { z } from 'zod';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ProductVersionSchema } from '../product/product-version.ts';
import {
  RecordedReleaseUnitSchema,
  ReleaseRelativeFileSchema,
  ReleaseUnitSchema,
} from './unit-contract.ts';

/** Maximum characters in one unit's declared release notes (`ReleaseUnitContentSchema`). */
export const RELEASE_NOTES_MAX_CHARS = 32_768;

/** Maximum serialized UTF-8 byte length of a `ReleaseContentSchema` payload. */
export const RELEASE_CONTENT_MAX_BYTES = 65_536;

const SourceFileSchema = z.strictObject({
  path: ReleaseRelativeFileSchema,
  sha256: Sha256HexSchema,
  bytes: z.number().int().nonnegative(),
});

export const ReleaseUnitContentSchema = z
  .strictObject({
    unit: RecordedReleaseUnitSchema,
    version: ProductVersionSchema,
    manifest: SourceFileSchema,
    changelog: SourceFileSchema,
    notes: z.discriminatedUnion('status', [
      z.strictObject({
        status: z.literal('declared'),
        text: z.string().trim().min(1).max(RELEASE_NOTES_MAX_CHARS),
      }),
      z.strictObject({ status: z.literal('empty') }),
      z.strictObject({ status: z.literal('not-declared') }),
    ]),
  })
  .superRefine((content, context) => {
    if (
      content.manifest.path !== content.unit.manifest ||
      content.changelog.path !== content.unit.changelog
    )
      context.addIssue({
        code: 'custom',
        message: 'release content files must match the declared unit',
      });
  });

/** Source description and runtime artifact evidence answer different questions. */
export const ReleaseContentSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('unavailable'),
      reason: z.enum([
        'release-unit-not-declared',
        'source-not-captured',
        'producer-not-declared',
        'source-unavailable',
      ]),
    }),
    z
      .strictObject({
        status: z.literal('declared'),
        schema: z.literal('release-content/v1'),
        repositoryId: PassportRepositoryIdentitySchema.shape.repositoryId,
        sha: GitShaSchema,
        units: z.array(ReleaseUnitContentSchema).min(1).max(32),
      })
      .superRefine((content, context) => {
        if (
          new Set(content.units.map((entry) => entry.unit.id)).size !==
          content.units.length
        )
          context.addIssue({
            code: 'custom',
            message: 'release content units must be unique',
          });
      }),
  ])
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <=
      RELEASE_CONTENT_MAX_BYTES,
    {
      error: 'release content exceeds its journal/command bound',
    },
  );
export type ReleaseContent = z.infer<typeof ReleaseContentSchema>;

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

export function assertReleaseContentNotes(content: ReleaseContent): void {
  if (
    content.status === 'declared' &&
    content.units.some((entry) => entry.notes.status !== 'declared')
  )
    throw new Error('release-content-notes-not-declared');
}
