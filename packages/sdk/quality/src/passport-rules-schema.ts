import { z } from 'zod';
import { BacklogStageSchema } from './backlog-reference.ts';
import { DATE_OR_TIMESTAMP, isDocumentTime } from './document-time.ts';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';

/**
 * When a rule began, to the hour if it arrived inside a day.
 *
 * At date precision "before the rule, same day" and "after" are the same value,
 * so an honest `since: today` reaches back over work written that morning —
 * exactly the retroactivity the threshold exists to prevent. One repository
 * declared it truthfully and got thirty-four findings against tasks written
 * hours before the rule landed, and its only outs were to lose half a day of
 * coverage or to invent the history the field exists to record.
 *
 * The precision of a threshold is bounded by the precision of what it is
 * compared against. An hour helps a repository that already writes an hour in
 * `created`; one that writes bare dates measured zero of five hundred and
 * twenty-five tasks carrying one, and for them the day is the only boundary
 * their data can separate.
 */
export const RuleSinceSchema = z
  .string()
  .regex(DATE_OR_TIMESTAMP)
  .refine(isDocumentTime, 'must name a real calendar date or timestamp');

/**
 * A field this repository's tasks owe, from the date it began owing it.
 *
 * The suite requires task classification by default. A repository replaces a default by the
 * same field name, and declares its additional requirements here. Identity fields such as
 * `participants` remain the repository's statement, independent of the classification defaults.
 */
/** The date of a task a dated requirement is compared with. */
export const RequirementBasisSchema = z.enum(['created', 'updated']);
export type RequirementBasis = z.infer<typeof RequirementBasisSchema>;

export const RequiredFieldSchema = z.strictObject({
  field: z.string().regex(/^[A-Za-z][\w-]*$/),
  since: RuleSinceSchema,
  /** The repository's explanation for its own threshold or scope, carried into the report. */
  reason: z.string().min(1).regex(/\S/).optional(),
  /**
   * What the value must look like, when presence is not the requirement.
   *
   * A field can be present and say nothing: `created: 2026-09-02` carries a
   * name and a day and satisfies a presence check while breaking the rule it
   * was declared for, because three sessions in one day are indistinguishable
   * by date. `timestamp` demands the day, the hour and the zone.
   */
  shape: z.literal('timestamp').optional(),
  /**
   * Where the requirement applies, when it does not apply everywhere.
   *
   * `completed` is owed by a closed task and meaningless on an idea, so a
   * requirement without this reaches `inbox` and demands a field nobody could
   * fill.
   */
  stages: z.array(BacklogStageSchema).min(1).optional(),
  /**
   * Which date of a task the threshold is compared with; `created` when absent.
   *
   * `created` asks the field of work written from the threshold on, and leaves the older backlog as
   * it was. `updated` asks it of every unclosed task touched from the threshold on, so a field
   * reaches the old backlog one edit at a time; a closed task is not edited again and is not asked.
   */
  basis: RequirementBasisSchema.optional(),
});

/**
 * Roles the `participants` log must carry, each from the date it began.
 *
 * "Somebody is listed" and "the author is recorded, and so is whoever did the
 * work" are different requirements, and only the second survives a handover: an
 * implementer appending their entry leaves the author in place, while a log with
 * one entry cannot say which of the two it holds. Alternatives are listed
 * together because the vocabulary is the repository's — one backlog closes work
 * under `implemented`, another under `led`, and this package decides neither.
 */
export const RequiredParticipantRoleSchema = z.strictObject({
  roles: z.array(z.string().min(1)).min(1),
  since: RuleSinceSchema,
  stages: z.array(BacklogStageSchema).min(1).optional(),
});

/**
 * Rules the repository has consciously not taken on, each with the reason.
 *
 * Every rule the suite ships applies by default; only a deferral is a decision, and the reason is
 * read by whoever finds it in six months, so it is not optional.
 */
export const DeferredRulesSchema = z.record(z.string().min(1), z.string().min(1));

/** The directories the semantic scan reads, relative to the repository root. */
export const QualityScanSchema = z.strictObject({
  roots: z.array(RepositoryRelativePathSchema).min(1),
});

/**
 * One workspace package allowed to carry its own `"version"` field because it is an independent
 * release line (for example a CLI, MCP server, published library or native desktop wrapper).
 */
export const VersionedWorkspacePackageSchema = z.strictObject({
  path: RepositoryRelativePathSchema,
  reason: z.string().min(1).regex(/\S/),
});

/**
 * Explicit allowlist of workspace packages permitted to declare `"version"` in their own
 * `package.json`; private internal packages outside this list must keep no `"version"` so the
 * repository holds a single product version.
 */
export const WorkspaceVersionsDeclarationSchema = z.strictObject({
  allow: z
    .array(VersionedWorkspacePackageSchema)
    .refine(
      (entries) => new Set(entries.map((entry) => entry.path)).size === entries.length,
      'each workspace package path may appear at most once in rules.workspaceVersions.allow',
    ),
});

/**
 * Optional opt-in strict-signal boundaries for repositories that read untrusted external data
 * or run collectors. Repositories that omit this declaration incur zero findings from these rules.
 */
export const StrictSignalsProfileSchema = z
  .strictObject({
    /** Repository-relative directory or file prefixes that parse untrusted external payloads. */
    externalReaders: z.array(RepositoryRelativePathSchema).min(1).optional(),
    /** Repository-relative directory or file prefixes of collectors where silent empty fallbacks hide errors. */
    collectors: z.array(RepositoryRelativePathSchema).min(1).optional(),
  })
  .refine(
    (value) =>
      (value.externalReaders !== undefined && value.externalReaders.length > 0) ||
      (value.collectors !== undefined && value.collectors.length > 0),
    'rules.strictSignals must declare at least one of externalReaders or collectors',
  );
export type StrictSignalsProfile = z.infer<typeof StrictSignalsProfileSchema>;

/** One non-hidden directory name under `<documentationRoot>/outbox/<recipient>/`. */
export const OutboxRecipientKeySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'outbox recipient key must be one non-hidden directory name without slashes',
  );

/** The Biome policy level a repository has accepted and must actually extend. */
export const BiomeProfileSchema = z.enum(['core', 'strict']);

const ExplainedExactPathSchema = z.strictObject({
  path: RepositoryRelativePathSchema,
  reason: z.string().min(1),
});

const FrontendQueryPackageSchema = z.strictObject({
  module: z.string().min(1),
  kind: z.enum(['owner', 'raw']),
  providerExports: z.array(z.string().min(1)).min(1).optional(),
});

/** A repository-owned frontend server-state boundary, interpreted from source AST. */
export const FrontendQueryBoundarySchema = z.strictObject({
  version: z.literal(1),
  presentation: z.array(z.string().min(1)).min(1),
  owners: z.array(z.string().min(1)).min(1),
  providers: z.array(ExplainedExactPathSchema).max(1),
  rawOwners: z.array(ExplainedExactPathSchema),
  queryPackages: z.array(FrontendQueryPackageSchema).min(1),
  apiClients: z.array(z.string().min(1)).min(1),
});

/**
 * An import this repository bans besides the raw packages DevKit bans. Biome replaces a rule's
 * options on the last override that matches a file, so a ban written in the repository's own
 * override would erase the DevKit patterns in the same files; declared here, it is materialised
 * with them into every override.
 */
export const RestrictedImportSchema = z.strictObject({
  /** Import specifier globs, as Biome's `noRestrictedImports` takes them. */
  group: z.array(z.string().min(1)).min(1),
  message: z.string().min(1),
  /** Directories that may import it: each path and everything beneath it. */
  except: z.array(z.string().min(1)).optional(),
});

/**
 * Where this repository's boundaries are, stated by the repository.
 *
 * The rules used to carry directory names inside their own text — a guess about
 * someone else's layout living in generic code. A guess also cannot be right:
 * widening it to unblock one project silently exempted every directory of that
 * name in every other.
 */
export const RepositoryBoundariesSchema = z.strictObject({
  /** Directories that own the repository's UI primitives and ship them. */
  uiPrimitives: z.array(z.string().min(1)),
  /** Directories allowed to import the raw MCP SDK. */
  mcpAdapter: z.array(z.string().min(1)),
  /** Directories allowed to import the MCP v2 client (normally tests/adapters). */
  mcpClientAdapter: z.array(z.string().min(1)).optional(),
  /** Browser/widget adapters allowed to import MCP Apps packages. */
  mcpAppsAdapter: z.array(z.string().min(1)).optional(),
  /**
   * The contract API path prefix a handwritten fetch must not target, or null
   * for a repository that serves no such API — the rule about it is then not
   * materialised at all rather than given an invented value.
   */
  apiPathPrefix: z.string().min(1).nullable(),
  /** The repository's own banned imports, composed with the ones this package bans. */
  restrictedImports: z.array(RestrictedImportSchema).optional(),
  /** Who may own frontend server state, when this repository has that layer. */
  frontendQuery: FrontendQueryBoundarySchema.optional(),
});
