import { z } from 'zod';
import { isConcreteSemverPartial } from '../../src/semantic-version.ts';
import {
  normalizeAiGatewayPath,
  normalizeAiProviderUrlPattern,
} from './ai-provider-boundary.ts';
import { BacklogStageSchema } from './backlog-reference.ts';
import { DATE_OR_TIMESTAMP, isDocumentTime } from './document-time.ts';
import { TaskSectionKeySchema } from './document-vocabulary.ts';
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

/** The date of a task a dated requirement is compared with. */
export const RequirementBasisSchema = z.enum(['created', 'updated']);
export type RequirementBasis = z.infer<typeof RequirementBasisSchema>;

/**
 * A field this repository's tasks owe, from the date it began owing it.
 *
 * What the suite requires of every task (`SUITE_TASK_REQUIREMENTS`) is not declared again: a
 * repository declares only what it asks in addition.
 */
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
 * A section this repository's tasks owe, from the date it began owing it, by the key of the
 * vocabulary: what the heading is called is `rules.vocabulary`. Only live tasks are asked.
 */
export const RequiredSectionSchema = z.strictObject({
  section: TaskSectionKeySchema,
  since: RuleSinceSchema,
  /** The date of a task the threshold is compared with, as for a required field. */
  basis: RequirementBasisSchema.optional(),
  /** Where the section is owed, when it is not in every live stage. */
  stages: z
    .array(BacklogStageSchema.extract(['inbox', 'planned', 'in-progress']))
    .min(1)
    .optional(),
  /** The repository's explanation, carried into the refusal. */
  reason: z.string().min(1).regex(/\S/).optional(),
});
export type RequiredSection = z.infer<typeof RequiredSectionSchema>;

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

/** One place where a program shows documents: a window, a page, a PDF. */
const DocumentViewSchema = z.strictObject({
  /** The blocks it draws; `records` is the lists other tools write. */
  draws: z.array(z.string().min(1)),
  /** The blocks it does not draw, each with its reason. */
  leaves: z.record(z.string().min(1), z.string().regex(/\S/)).optional(),
  /**
   * A command of the repository that shows the document whose path is its last argument, and prints the words a
   * person reads there before opening anything.
   */
  prints: z.tuple([z.string().min(1)], z.string().min(1)),
  /** The systems the command runs on; every one without it. */
  on: z
    .array(z.enum(['darwin', 'linux']))
    .min(1)
    .optional(),
});

/** The document blocks of a repository: the ones it defines itself, and the places that show them. */
export const DocumentBlocksDeclarationSchema = z.strictObject({
  /** A module that exports `documentBlockSchemas`: lowercase block fence names to Zod schemas. */
  schemas: RepositoryRelativePathSchema.optional(),
  /** Every place where this program shows documents, by a name of its own. */
  views: z.record(z.string().min(1), DocumentViewSchema).optional(),
});

/** The directories the semantic scan reads, relative to the repository root. */
export const QualityScanSchema = z.strictObject({
  roots: z.array(RepositoryRelativePathSchema).min(1),
  /** Folders with TypeScript the checks leave out on purpose: fixtures, templates, old measurements. */
  outside: z
    .array(
      z.strictObject({
        path: RepositoryRelativePathSchema,
        reason: z.string().min(1).regex(/\S/),
      }),
    )
    .min(1)
    .refine(
      (entries) => new Set(entries.map((entry) => entry.path)).size === entries.length,
      'each path may appear at most once in rules.scan.outside',
    )
    .optional(),
});

/**
 * A message catalog whose locales must hold the same keys: `<root>/<locale>/<name>.json` or
 * `<root>/<locale>.json`. Each locale is compared with `reference`, or, without one, with every key
 * any locale of the catalog holds.
 */
const LocaleCatalogSchema = z.strictObject({
  root: RepositoryRelativePathSchema,
  reference: z.string().min(1).optional(),
});

/** The message catalogs `locale-key-parity` compares. */
export const I18nDeclarationSchema = z.strictObject({
  catalogs: z.array(LocaleCatalogSchema).min(1),
});
export type I18nDeclaration = z.infer<typeof I18nDeclarationSchema>;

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

function isUnicodeScript(name: string): boolean {
  try {
    return new RegExp(`\\p{Script=${name}}`, 'u').source !== '';
  } catch {
    // tolerates: the engine refuses a name that is no script, which is the answer asked for.
    return false;
  }
}

/** The scripts a repository writes its documents and comments in; absent, nobody asks. */
export const ProseScriptsSchema = z
  .array(
    z
      .string()
      .regex(/^[A-Z][A-Za-z_]+$/)
      .refine(
        isUnicodeScript,
        'must be the Unicode name of a script, such as Latin or Han',
      ),
  )
  .min(1);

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

/**
 * Opt-in physical AI provider boundary under `rules.aiProviders`.
 *
 * Repositories that declare `gatewayPaths` enforce three checks outside those paths:
 * no direct vendor AI SDK or StitchKit provider-leaf imports/`require()`, no raw HTTP calls to
 * known AI provider API URLs, and no model-name substring capability heuristics (`model.includes`,
 * `modelId.startsWith`, etc.). Repositories that omit `rules.aiProviders` are unaffected.
 */
export const AiProvidersPolicySchema = z.strictObject({
  /**
   * Repository-relative gateway directories or files (optional trailing `/**` accepted) allowed to
   * import AI provider SDKs/leaves, call provider HTTP endpoints, and inspect provider model IDs.
   */
  gatewayPaths: z
    .array(
      z
        .string()
        .min(1)
        .refine(
          (value) => normalizeAiGatewayPath(value) !== null,
          'must be a concrete repository-relative path (optional trailing /** allowed; root wildcards, absolute paths and ".." are refused)',
        ),
    )
    .min(1),
  /** Allow direct AI provider imports, URLs and model checks inside test and test-helper files (`*.test.*`, `*.spec.*`, `*.test-support.*`, `*.fixture.*`, `__tests__/**`, `test/**`, `tests/**`). */
  allowDirectInTests: z.boolean().optional(),
  /** Extra package specifiers or scoped wildcards (e.g. `@custom-ai/*`) restricted outside `gatewayPaths`. */
  extraPackages: z.array(z.string().trim().min(1).regex(/\S/)).min(1).optional(),
  /** Extra provider API host or host/path patterns (e.g. `api.custom-ai.example`) forbidden outside `gatewayPaths`. */
  extraProviderUrls: z
    .array(
      z
        .string()
        .min(1)
        .refine(
          (value) => normalizeAiProviderUrlPattern(value) !== null,
          'must be a concrete provider host or host/path (such as api.example.com or example.com/api)',
        ),
    )
    .min(1)
    .optional(),
});
export type AiProvidersPolicy = z.infer<typeof AiProvidersPolicySchema>;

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

const MAX_NPM_PACKAGE_NAME_LENGTH = 214;
const NPM_PACKAGE_NAME_PATTERN =
  /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u;

function isValidNpmPackageName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_NPM_PACKAGE_NAME_LENGTH &&
    NPM_PACKAGE_NAME_PATTERN.test(name)
  );
}

/**
 * Parse a `rules.dependencies.pin` key into its optional workspace-relative directory and npm
 * package name, returning `null` for any malformed key.
 */
export function parseDependencyPinKey(
  key: string,
): { readonly workspace: string | null; readonly packageName: string } | null {
  const colonIndex = key.indexOf(':');
  if (colonIndex === -1) {
    return isValidNpmPackageName(key) ? { workspace: null, packageName: key } : null;
  }
  const workspace = key.slice(0, colonIndex);
  const packageName = key.slice(colonIndex + 1);
  if (packageName.includes(':')) return null;
  if (!RepositoryRelativePathSchema.safeParse(workspace).success) return null;
  if (!isValidNpmPackageName(packageName)) return null;
  return { workspace, packageName };
}

function isValidSemverComparator(token: string): boolean {
  const versionPart = token.replace(/^(?:>=|<=|>|<|=|\^|~)/u, '');
  return versionPart.length > 0 && isConcreteSemverPartial(versionPart);
}

function isValidDependencyPinRange(raw: string): boolean {
  if (raw.length === 0 || raw.trim() !== raw || raw.includes(':')) return false;
  const branches = raw.split('||');
  for (const branch of branches) {
    const trimmed = branch.trim();
    if (trimmed.length === 0) return false;
    if (trimmed.includes(' - ')) {
      const bounds = trimmed.split(/\s+-\s+/u);
      if (bounds.length !== 2) return false;
      const [low, high] = bounds;
      if (
        low === undefined ||
        high === undefined ||
        !isConcreteSemverPartial(low.trim()) ||
        !isConcreteSemverPartial(high.trim())
      ) {
        return false;
      }
      continue;
    }
    const normalized = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/gu, '$1');
    const tokens = normalized.split(/\s+/u);
    if (tokens.length === 0 || !tokens.every(isValidSemverComparator)) return false;
  }
  return true;
}

/** A global npm package name (`<pkg>`) or workspace-scoped key (`<workspace-rel>:<pkg>`). */
export const DependencyPinKeySchema = z
  .string()
  .min(1)
  .refine(
    (value) => parseDependencyPinKey(value) !== null,
    'must be an npm package name (<pkg>) or normalized workspace-scoped key (<workspace-rel>:<pkg>)',
  );
export type DependencyPinKey = z.infer<typeof DependencyPinKeySchema>;

/** One declared dependency pin with its concrete SemVer range and mandatory explanation. */
export const DependencyPinSchema = z.strictObject({
  range: z
    .string()
    .min(1)
    .refine(
      isValidDependencyPinRange,
      'must be a concrete SemVer version or range (workspace:*, latest, next, *, file:, link:, http(s): and git+ are refused)',
    ),
  reason: z.string().trim().min(1, 'reason must be a non-empty string'),
});
export type DependencyPin = z.infer<typeof DependencyPinSchema>;

const GITHUB_RELEASE_REPOSITORY_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const TARBALL_ASSET_TEMPLATE_PATTERN = /^[A-Za-z0-9._@{}-]+\.tgz$/u;
const TARBALL_TAG_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const PUBLIC_KEY_PEM_HEADER = '-----BEGIN PUBLIC KEY-----';
const PUBLIC_KEY_PEM_FOOTER = '-----END PUBLIC KEY-----';

function isValidTarballAssetTemplate(value: string): boolean {
  if (!TARBALL_ASSET_TEMPLATE_PATTERN.test(value)) return false;
  if (value.includes('..') || value.startsWith('.')) return false;
  const parts = value.split('{version}');
  if (parts.length !== 2) return false;
  return (
    !parts[0]?.includes('{') &&
    !parts[0]?.includes('}') &&
    !parts[1]?.includes('{') &&
    !parts[1]?.includes('}')
  );
}

function hasPublicKeyPemEnvelope(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.startsWith(PUBLIC_KEY_PEM_HEADER) && trimmed.endsWith(PUBLIC_KEY_PEM_FOOTER)
  );
}

/** An npm package name declared as a signed `file:` tarball dependency. */
export const DependencyTarballKeySchema = z
  .string()
  .min(1)
  .refine(isValidNpmPackageName, 'must be a valid npm package name');
export type DependencyTarballKey = z.infer<typeof DependencyTarballKeySchema>;

/**
 * Signed GitHub Release source for a `file:` tarball dependency in `rules.dependencies.tarballs`.
 *
 * Each release must publish the `.tgz` asset matching `asset` alongside `SHA256SUMS` and its
 * Ed25519 signature `SHA256SUMS.sig`, verified against `publicKeyPem` or `publicKeyFile`.
 */
export const SignedTarballDependencySchema = z
  .strictObject({
    repository: z
      .string()
      .regex(
        GITHUB_RELEASE_REPOSITORY_PATTERN,
        'must be a GitHub owner/repo identifier, never a URL or filesystem path',
      ),
    asset: z
      .string()
      .min(1)
      .refine(
        isValidTarballAssetTemplate,
        'must be a single .tgz filename containing {version} once, without path separators or ".."',
      ),
    tagPrefix: z
      .string()
      .min(1)
      .regex(
        TARBALL_TAG_PREFIX_PATTERN,
        'must start with an ASCII letter or digit and contain only ASCII letters, digits, ".", "_", "-" or "/"',
      )
      .refine((value) => !value.includes('..'), 'must not contain ".."')
      .optional(),
    publicKeyPem: z
      .string()
      .min(1)
      .refine(
        hasPublicKeyPemEnvelope,
        'must be a PEM-encoded SPKI public key (BEGIN PUBLIC KEY ... END PUBLIC KEY)',
      )
      .optional(),
    publicKeyFile: RepositoryRelativePathSchema.optional(),
  })
  .superRefine((entry, context) => {
    const hasPem = entry.publicKeyPem !== undefined;
    const hasFile = entry.publicKeyFile !== undefined;
    if (hasPem === hasFile) {
      context.addIssue({
        code: 'custom',
        path: [hasPem ? 'publicKeyFile' : 'publicKeyPem'],
        message: 'declare exactly one of publicKeyPem or publicKeyFile',
      });
    }
  });
export type SignedTarballDependency = z.infer<typeof SignedTarballDependencySchema>;

/** Declarative dependency policy under `rules.dependencies`, enforced by quality checks and `devkit deps upgrade`. */
export const DependenciesPolicySchema = z
  .strictObject({
    pin: z.record(DependencyPinKeySchema, DependencyPinSchema).optional(),
    tarballs: z
      .record(DependencyTarballKeySchema, SignedTarballDependencySchema)
      .optional(),
  })
  .superRefine((policy, context) => {
    if (policy.pin === undefined || policy.tarballs === undefined) return;
    for (const packageName of Object.keys(policy.tarballs)) {
      if (Object.hasOwn(policy.pin, packageName)) {
        context.addIssue({
          code: 'custom',
          path: ['tarballs', packageName],
          message: `cannot declare "${packageName}" in both rules.dependencies.pin and rules.dependencies.tarballs`,
        });
      }
    }
  });
export type DependenciesPolicy = z.infer<typeof DependenciesPolicySchema>;
