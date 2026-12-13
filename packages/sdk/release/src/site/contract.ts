import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

const Bytes = z.int().nonnegative();
const Milliseconds = z.number().nonnegative();
const SiteLimitsSchema = z.strictObject({
  concurrency: z.int().min(1).max(32).default(4),
  requestsPerSecond: z.int().min(1).max(1000).default(10),
  maxDepth: z.int().min(0).max(32).default(5),
  maxRedirects: z.int().min(0).max(20).default(5),
  maxTargets: z.int().min(1).max(100_000).default(50_000),
  maxBytes: z
    .int()
    .min(1)
    .max(64 * 1024 * 1024)
    .default(8 * 1024 * 1024),
  requestTimeoutMs: z.int().min(1).max(300_000).default(10_000),
  timeoutMs: z.int().min(1).max(86_400_000).default(7_200_000),
});

const Address = z.string().min(1).max(8192);
const Language = z
  .string()
  .regex(/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i)
  .max(64)
  .toLowerCase();
const Mapping = z.union([
  z.strictObject({ origin: Address, target: Address }),
  z.strictObject({ origin: Address, unix: z.string().startsWith('/').max(4096) }),
]);
export type SiteMapping = z.infer<typeof Mapping>;

export const SiteProfileSchema = z.strictObject({
  schema: z.literal('site-profile/v1'),
  build: z.string().trim().min(1).max(256),
  buildFile: z.string().min(1).optional(),
  origins: z.array(Mapping).min(1).max(64),
  sitemap: Address,
  expectedUrls: z.array(Address).max(100_000).optional(),
  publicPaths: z.array(Address).max(100_000).default([]),
  robots: z.strictObject({
    agent: z.string().regex(/^[a-zA-Z_-][a-zA-Z0-9_-]{0,62}$/),
    crawl: z.enum(['allow', 'deny']),
    index: z.enum(['allow', 'deny']),
  }),
  languages: z.array(Language).max(64).default([]),
  limits: SiteLimitsSchema.prefault({}),
  thresholds: z
    .strictObject({
      ttfbMs: Milliseconds.optional(),
      wireBytes: Bytes.optional(),
      htmlBytes: Bytes.optional(),
    })
    .default({}),
});
export type SiteProfile = z.infer<typeof SiteProfileSchema>;

export const SiteProblemSchema = z.enum([
  'url-invalid',
  'origin-denied',
  'request-failed',
  'request-timeout',
  'response-too-large',
  'encoding-unsupported',
  'decompression-failed',
  'invalid-utf8',
  'redirect',
  'location-unexpected',
  'location-missing',
  'location-ambiguous',
  'redirect-cycle',
  'redirect-limit',
  'status-not-200',
  'not-html',
  'html-invalid',
  'canonical-missing',
  'canonical-duplicate',
  'canonical-invalid',
  'canonical-mismatch',
  'language-missing',
  'language-unexpected',
  'hreflang-missing',
  'hreflang-duplicate',
  'hreflang-invalid',
  'hreflang-target',
  'hreflang-language',
  'hreflang-return',
  'hreflang-self',
  'robots-disallowed',
  'robots-allowed',
  'header-noindex',
  'meta-noindex',
  'noindex-missing',
  'ttfbMs-limit',
  'wireBytes-limit',
  'htmlBytes-limit',
  'ttfbMs-unknown',
  'wireBytes-unknown',
  'htmlBytes-unknown',
]);
export type SiteProblem = z.infer<typeof SiteProblemSchema>;

const Observation = z.strictObject({
  url: Sha256HexSchema,
  status: z.int().min(100).max(599),
  location: Sha256HexSchema.nullable(),
  ttfbMs: Milliseconds,
  wireBytes: Bytes.nullable(),
});
export type SiteObservation = z.infer<typeof Observation>;

const Metadata = z.strictObject({
  canonicals: z.array(Sha256HexSchema).max(2),
  language: Sha256HexSchema.nullable(),
  alternates: z
    .array(z.strictObject({ language: Sha256HexSchema, url: Sha256HexSchema }))
    .max(65),
  headerNoindex: z.boolean(),
  metaNoindex: z.boolean(),
});
export type SiteMetadata = z.infer<typeof Metadata>;

export const SitePageSchema = z.strictObject({
  url: Sha256HexSchema,
  hops: z.array(Observation).max(21),
  status: Observation.shape.status.nullable(),
  robotsAllowed: z.boolean(),
  seo: Metadata.nullable(),
  metrics: z.strictObject({
    ttfbMs: Milliseconds.nullable(),
    wireBytes: Bytes.nullable(),
    htmlBytes: Bytes.nullable(),
  }),
  issues: z.array(SiteProblemSchema),
});
export type SitePage = z.infer<typeof SitePageSchema>;

const Ids = z.array(Sha256HexSchema).max(100_000);
export const SiteReportSchema = z.strictObject({
  schema: z.literal('site-report/v1'),
  build: Sha256HexSchema,
  profile: Sha256HexSchema,
  inventory: Sha256HexSchema,
  pages: z.array(SitePageSchema).min(1).max(100_000),
  missing: Ids,
  unexpected: Ids,
  ok: z.boolean(),
});
export type SiteReport = z.infer<typeof SiteReportSchema>;

const Category = z.enum(['status', 'seo', 'metrics', 'issues']);
export type SiteChange = z.infer<typeof Category>;
const Comparison = z.strictObject({
  schema: z.literal('site-comparison/v1'),
  before: Sha256HexSchema,
  after: Sha256HexSchema,
  profile: Sha256HexSchema,
  added: Ids,
  removed: Ids,
  changed: z.array(
    z.strictObject({
      url: Sha256HexSchema,
      fields: z.array(Category),
      before: SitePageSchema,
      after: SitePageSchema,
    }),
  ),
});
export type SiteComparison = z.infer<typeof Comparison>;
export const SiteOutputSchema = z.discriminatedUnion('schema', [
  SiteReportSchema,
  Comparison,
]);
