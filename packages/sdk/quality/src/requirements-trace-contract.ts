import { z } from 'zod';

/** One block of a requirements document, as the index holds it. */
export const RequirementBlockSchema = z.object({
  id: z.string().min(1),
  section: z.string(),
  kind: z.enum(['heading', 'paragraph', 'table-row']),
  text: z.string().min(1),
});
export type RequirementBlock = z.infer<typeof RequirementBlockSchema>;

export const RequirementsIndexSchema = z.object({
  schemaVersion: z.literal(1),
  source: z.string(),
  sha256: z.string().length(64),
  blocks: z.array(RequirementBlockSchema).min(1),
});

/** `quotePages` answers for a quote of a block that lies on two pages, and beats `pages`. */
export const RequirementPagesSchema = z.object({
  pages: z.record(z.string(), z.number().int().positive()),
  quotePages: z
    .record(z.string(), z.record(z.string(), z.number().int().positive()))
    .optional(),
});
export type RequirementPages = z.infer<typeof RequirementPagesSchema>;

export const TraceEntrySchema = z.object({
  id: z.string().min(1),
  quote: z.string().min(1),
  section: z.string().min(1),
  page: z.number().int().positive(),
  kind: z.enum(['requirement', 'heading', 'context']),
  disposition: z.enum(['covered', 'open-question', 'client-decided', 'not-applicable']),
  spec: z.string().min(1),
  models: z.array(z.string()).default([]),
  service: z.string().nullable().optional(),
  screen: z.string().nullable().optional(),
  task: z.string().nullable().optional(),
  /** Other tasks that claim this block in `requirements`. */
  alsoTasks: z.array(z.string()).default([]),
  check: z.string().nullable().optional(),
  questions: z.array(z.string()).default([]),
});
export type TraceEntry = z.infer<typeof TraceEntrySchema>;

const pathsSchema = z.array(z.string().min(1));

/**
 * Where a project keeps each side of its trace. Everything that is a project's own word or
 * address arrives here: the shape of a block id, a question, a contract, a route status.
 */
export const RequirementsTraceDeclarationSchema = z.strictObject({
  schema: z.literal('requirements-trace/v1'),
  index: z.string().min(1),
  pages: z.string().min(1),
  /** A directory of JSON arrays of entries, one file per domain. */
  trace: z.string().min(1),
  idPattern: z.string().min(1).default('^[A-Z]+-\\d+$'),
  /** The original document; with it the digest and every page are recomputed. */
  source: z.string().min(1).optional(),
  /** `{ blocks: { <id>: <reason> } }`: blocks that require nothing, each with its reason. */
  nonRequirements: z.string().min(1).optional(),
  backlogRoots: pathsSchema.min(1).default(['docs/backlog']),
  /** Directories of Markdown specifications `spec` may name. */
  specs: pathsSchema.min(1),
  /** Further documents a `service` literal may stand in. */
  specTexts: pathsSchema.default([]),
  questions: z
    .strictObject({ files: pathsSchema.min(1), pattern: z.string().min(1) })
    .optional(),
  /** A directory of `.prisma` files; `Model` and `Model.field` become known names. */
  prismaSchema: z.string().min(1).optional(),
  routes: z
    .strictObject({
      document: z.string().min(1),
      /** Directory of `page.tsx` files; without it the table is read and not compared. */
      pages: z.string().min(1).optional(),
      /** The route segment the page directory stands for, such as a locale. */
      rootSegment: z.string().min(1).optional(),
      built: z.array(z.string().min(1)).default([]),
      planned: z.array(z.string().min(1)).default([]),
      /** Every page file under this prefix must stand in the table. */
      listedPrefix: z.string().min(1).optional(),
    })
    .optional(),
  operations: z
    .strictObject({
      /** First cells of the header row of an operations table. */
      headers: z.array(z.string().min(1)).min(1),
      /** Regular expression whose first non-empty group names the contract of the tables below. */
      contractIntro: z.string().min(1),
    })
    .optional(),
});
export type RequirementsTraceDeclaration = z.infer<
  typeof RequirementsTraceDeclarationSchema
>;

/** Everything a trace is compared with, already read. */
export interface TraceWorld {
  idPattern: RegExp;
  blocks: Map<string, string>;
  blockKinds: Map<string, string>;
  nonRequirements: Map<string, string>;
  pages: Map<string, number>;
  quotePages?: Map<string, Record<string, number>>;
  taskFiles: Set<string>;
  /** `requirements` of every task outside `icebox`, including completed tasks. */
  taskRequirements: Map<string, Set<string>>;
  /** Tasks in `icebox`: they claim nothing, and no requirement is covered by one. */
  frozenTasks?: Set<string>;
  questions: Set<string>;
  schema: Set<string>;
  specAnchors: Map<string, Set<string>>;
  routes: Set<string>;
  /** The document the routes come from, as a finding names it. */
  routesLabel: string;
  operations: Set<string>;
  specText: string;
}
