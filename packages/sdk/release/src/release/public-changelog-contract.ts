import { z } from 'zod';
import { ReleaseSummaryPolicySchema } from './changelog-summary.ts';

/** Default headline length soft warning threshold (characters, with markdown link URLs stripped). */
export const DEFAULT_BULLET_LENGTH_SOFT_LIMIT = 300;

export const PublicChangelogRelativeLinkSchema = z.strictObject({
  line: z.number().int().positive(),
  label: z.string(),
  rawTarget: z.string().min(1),
  path: z.string().min(1),
  anchor: z.string(),
  rootRelative: z.boolean(),
});
export type PublicChangelogRelativeLink = z.infer<
  typeof PublicChangelogRelativeLinkSchema
>;

export const PublicChangelogBulletItemSchema = z.strictObject({
  line: z.number().int().positive(),
  text: z.string(),
});
export type PublicChangelogBulletItem = z.infer<typeof PublicChangelogBulletItemSchema>;

export const PublicChangelogSubsectionSchema = z.strictObject({
  heading: z.string().min(1),
  line: z.number().int().positive(),
  body: z.string(),
  items: z.array(PublicChangelogBulletItemSchema),
});
export type PublicChangelogSubsection = z.infer<typeof PublicChangelogSubsectionSchema>;

export const PublicChangelogBreakingMarkerSchema = z.strictObject({
  line: z.number().int().positive(),
  kind: z.enum([
    'breaking-heading',
    'warning-heading',
    'removed-section',
    'leading-breaking',
    'who-must-act',
  ]),
  sectionHeading: z.string().nullable(),
  text: z.string(),
});
export type PublicChangelogBreakingMarker = z.infer<
  typeof PublicChangelogBreakingMarkerSchema
>;

export const PublicChangelogRuleContextSchema = z.strictObject({
  version: z.string().min(1),
  previousVersion: z.string().min(1).nullable(),
  date: z.string().nullable(),
  headingLine: z.number().int().positive(),
  sectionBody: z.string(),
  summary: z.string().nullable(),
  hasBreaking: z.boolean(),
  breakingMarkers: z.array(PublicChangelogBreakingMarkerSchema),
  sections: z.array(PublicChangelogSubsectionSchema),
  relativeLinks: z.array(PublicChangelogRelativeLinkSchema),
});
export type PublicChangelogRuleContext = z.infer<typeof PublicChangelogRuleContextSchema>;

export const PublicChangelogPolicySchema = z.strictObject({
  summary: ReleaseSummaryPolicySchema.optional(),
  sections: z.enum(['required', 'optional']).optional(),
  allowedHeadings: z.array(z.string().min(1)).min(1).optional(),
  requireDate: z.boolean().optional(),
  requireBreakingAudience: z.boolean().optional(),
  enforceVersionCalibre: z.boolean().optional(),
  forbidSplitBulletLists: z.boolean().optional(),
  forbidCyrillic: z.boolean().optional(),
  bulletLengthSoftLimit: z.number().int().positive().nullable().optional(),
  warnUnlinkedDocPaths: z.boolean().optional(),
  warnUnlinkedAdrReferences: z.boolean().optional(),
});
export type PublicChangelogPolicy = z.infer<typeof PublicChangelogPolicySchema>;

export interface RewriteChangelogRelativeLinksOptions {
  readonly repository: string;
  readonly ref: string;
  readonly linkBaseDir?: string;
  readonly githubOrigin?: string;
}

export type RelativePathResolution =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'root-relative' | 'escapes-root' };
