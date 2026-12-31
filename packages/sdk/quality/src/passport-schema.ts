import { z } from 'zod';
import { PassportRepositoryIdentitySchema } from '../../src/passport-repository-identity.ts';
import { BacklogStageSchema } from './backlog-reference.ts';
import { timeZoneProblem } from './document-time.ts';
import { VocabularyDeclarationSchema } from './document-vocabulary.ts';
import { OwnerAcceptedHistorySchema } from './owner-accepted-history-contract.ts';
import {
  identityRefinementProblem,
  WipLimitSchema,
} from './participant-identity-refinements.ts';
import { ProjectAboutSchema } from './passport-about-schema.ts';
import {
  DeclaredDomainSchema,
  PairedRepoSchema,
  PairedSourceSchema,
} from './passport-declared-schema.ts';
import { ProjectPresentationSchema } from './passport-presentation-schema.ts';
import { refinePassport } from './passport-refinements.ts';
import {
  AiProvidersPolicySchema,
  BiomeProfileSchema,
  DeferredRulesSchema,
  DependenciesPolicySchema,
  DocumentBlocksDeclarationSchema,
  I18nDeclarationSchema,
  OutboxRecipientKeySchema,
  ProseScriptsSchema,
  QualityScanSchema,
  RepositoryBoundariesSchema,
  RequiredFieldSchema,
  RequiredParticipantRoleSchema,
  RequiredSectionSchema,
  RuleSinceSchema,
  StrictSignalsProfileSchema,
  WorkspaceVersionsDeclarationSchema,
} from './passport-rules-schema.ts';
import {
  RepositoryIdSchema,
  RepositoryPolicySchema,
  RepositoryRelativePathSchema,
  RepositoryRoleSchema,
  RepositorySurfaceSchema,
} from './repository-content-contract.ts';
import {
  DEFAULT_FIELD_ORDER,
  DEFAULT_REFERENCE_FIELDS,
  DeclaredBacklogRootsSchema,
  DeclaredDocumentationRootsSchema,
  DeclaredHeaderFieldsSchema,
  DeclaredReferenceFieldsSchema,
  referenceFieldValues,
  retiredFieldOrderMessage,
  retiredFieldOrderOwnFields,
} from './repository-layout-schema.ts';
import { RuleFilesDeclarationSchema } from './rule-files-declaration.ts';
import { isReplacedTaskField, repeatsSuiteRequirement } from './task-header-fields.ts';
import { VirtualModuleDeclarationSchema } from './virtual-module-contract.ts';

/*
 * The declaration as shape alone, with nothing that touches a filesystem or a
 * subprocess.
 *
 * A consumer reads `.passport.json` on the Node side and then carries the
 * `domain` and `source` blocks into a package built for the browser as well. The
 * module that reads a declaration has to verify the checkout's identity, so it
 * starts `git` and imports `node:fs`, and importing its schemas dragged
 * both into a bundle that cannot have them. The consumer's way out was to carry
 * the blocks as unchecked JSON with a type taken by `import type` — a validated
 * contract on one side of a border and prose on the other.
 *
 * The research header drew this border already and the declaration had not. What
 * lives here is every schema and constant; what lives next door is reading,
 * verifying and deriving. The schemas are not re-exported from there, because two
 * paths to one binding is the second name this suite refuses everywhere else, and
 * a compatibility re-export would have been the layer this repository says it
 * does not ship.
 */
/**
 * The passport: the document a repository states itself with.
 *
 * It was `.repository.json` while it described a repository — a key, roots for
 * documentation, rules for a backlog. What it holds now is the product: its name,
 * this repository's role in it, the successor when there is one, who asked for the
 * work, the money, where the orders are kept, the sites it answers on. A document
 * that says all of that is not a repository config, and the word `repository` read
 * it as one.
 *
 * `passport` is the word for what it does: a product presents itself with it, and
 * everything else in the fleet — the collector, the hub, the content check, a
 * release naming the repository it was built from — reads that presentation rather
 * than guessing from a directory name.
 *
 * Hidden, like the document it renames: it is metadata at the root of a checkout
 * and sits with the other dotfiles rather than competing with the README for the
 * first thing a reader sees.
 */
export const PASSPORT_FILE = '.passport.json';

/**
 * The names this file replaces, refused rather than read.
 *
 * A transition period accepting either name would be a second name for one
 * thing, which is the defect this file exists to remove; so a repository
 * carrying only an old name is told what to write instead of being silently
 * given defaults. Silence is the dangerous outcome and not a theoretical one:
 * three separate readers call the reader below, and each of them treats "no
 * declaration" as "this repository declares nothing", applies defaults and
 * reports green over requirements that have simply vanished.
 *
 * `.repository.json` is the newest of them and uses the same schema as
 * `.passport.json`, so any remaining checkout only needs to rename it manually to
 * `.passport.json`. It is listed here for the same reason as the other two: any
 * repository still carrying an old name is refused rather than silently defaulted.
 */
export const SUPERSEDED_PASSPORT_FILES: readonly string[] = [
  '.backlog-contract.json',
  'quality.config.json',
  '.repository.json',
];

/** The rules a repository declares about itself; a repository judges its own document by exactly these. */
export const PassportRulesSchema = z.strictObject({
  ownerAcceptedHistory: z.array(OwnerAcceptedHistorySchema).optional(),
  virtualModules: z.array(VirtualModuleDeclarationSchema).optional(),
  requiredFields: z.array(RequiredFieldSchema).optional(),
  requiredParticipantRoles: z.array(RequiredParticipantRoleSchema).optional(),
  /** The sections a live task must have, by the keys of `vocabulary`. */
  requiredSections: z.array(RequiredSectionSchema).optional(),
  /**
   * Frontmatter fields whose value is a list of references.
   *
   * Which fields carry references is a convention the writing repository
   * owns, so it is supplied rather than compiled in.
   */
  referenceFields: DeclaredReferenceFieldsSchema.optional(),
  /** The hour from which a signature written as prose is refused. */
  executorProseSince: RuleSinceSchema.optional(),
  /**
   * The hour from which a handover with no address is refused.
   *
   * Dated for the same reason every other rule here is, and more sharply:
   * this one is not repairable. The sender's address is a fact the
   * receiving side must not invent, so a record written before the rule
   * cannot be brought into line by `--write`, by hand, or at all — a
   * closed record is immutable besides. Undated, the rule reached back
   * over exactly that history and made a consumer's backlog red forever,
   * and a gate that is red forever teaches people not to read it.
   *
   * Before the hour the record is named in the report and not counted;
   * from it, a handover that does not say where to answer fails.
   */
  handoverAddressSince: RuleSinceSchema.optional(),
  /**
   * The hour from which an `implemented` row on a task in `inbox`, `planned` or `done` with no
   * closed checkbox is refused (backlog inspection preserves lawful `in-progress` -> `planned`
   * pauses backed by a valid machine blocker). Read against the row's own `at`.
   */
  implementedRoleSince: RuleSinceSchema.optional(),
  /** Validate each new participant entry; prior entries remain audit-only. */
  participantIdentitySince: RuleSinceSchema.optional(),
  /**
   * The hour from which a private AI participant row names its session once: `address` is
   * required and is a route key, `title` is written only when the address names no session
   * by itself (`sessionNameOf` is `null`) and is refused beside one that does. Rows before
   * the hour are judged by the earlier rule. Needs `participantIdentitySince`.
   */
  participantSessionNameSince: RuleSinceSchema.optional(),
  /**
   * The hour from which an AI participant row must carry a non-empty exact runtime `model`.
   * Rows before the hour continue to accept explicit unknown `model: ''`. Needs `participantIdentitySince`.
   */
  participantModelRequiredSince: RuleSinceSchema.optional(),
  /**
   * The hour from which a private AI participant row must carry a non-empty `project` key and
   * opaque `*:app/<id>` addresses must carry a non-empty `title`. Needs `participantIdentitySince`.
   */
  participantProjectSince: RuleSinceSchema.optional(),
  /**
   * The hour from which epoch journals (`docs/epochs/*.md`) must carry append-only `participants`
   * attribution for opening (`event: open`), each slice (`event: slice:<N>`) and closing
   * (`event: close`), validated via `participantSchema(policy)`. Earlier journals stay historical.
   */
  epochParticipantSince: RuleSinceSchema.optional(),
  /**
   * The hour from which a task body owes the plan-and-acceptance form:
   * boxes only in the two lists, evidence under every tick, no open box in
   * a closed record. Dated like every rule here, so history written before
   * the form is not refused for a shape it never promised.
   */
  taskBodySince: RuleSinceSchema.optional(),
  /**
   * The hour from which ticked items and transfers owe mechanical evidence checks:
   * non-empty non-placeholder evidence without non-completion markers, existing cited
   * file/test paths, valid moved-line `… → <task>.md` targets, non-copy-pasted
   * acceptance evidence, and working-tree `edited-after-completed` warnings.
   */
  taskEvidenceSince: RuleSinceSchema.optional(),
  /**
   * The words this repository's task bodies and journals are marked up with: the name of a
   * ready vocabulary (`en`, `ru`) or an object of labels for a language of its own. Owed
   * wherever a body or a journal is read; a reader without it refuses with the declaration.
   */
  vocabulary: VocabularyDeclarationSchema.optional(),
  /** Maximum active `in-progress/` tasks per executor; declaring it enables `wip-limit-exceeded` (no default; excludes 1 coordinator umbrella). */
  maxInProgressPerAddress: WipLimitSchema.optional(),
  /** Declared visibility policy per outbox recipient folder (`docs/outbox/<recipient>/`). */
  outboxRecipientPolicies: z
    .record(OutboxRecipientKeySchema, RepositoryPolicySchema)
    .optional(),
  rawArtifactRegistry: RepositoryRelativePathSchema.optional(),
  /**
   * The fields this repository's tasks carry beyond the suite order, each with its reason.
   *
   * The order itself is the suite's (`DEFAULT_FIELD_ORDER`); these follow it in
   * the order declared. Presence is still `requiredFields`; this is shape.
   */
  headerFields: DeclaredHeaderFieldsSchema.optional(),
  /**
   * The retired whole-order key.
   *
   * Read only to be refused: `PassportSchema` names the migration its own list
   * implies, and the catalog reader passes it over, so a repository not yet
   * migrated stays in the catalog.
   */
  fieldOrder: z.unknown().optional(),
  /** Stages a mechanical repair may write into. */
  writeStages: z.array(BacklogStageSchema).min(1).optional(),
  /** Rules this repository defers, by file name, each with its reason; every other shipped rule applies. */
  deferred: DeferredRulesSchema.optional(),
  /** What `devkit quality check` scans; declared once here instead of in a script. */
  scan: QualityScanSchema.optional(),
  /** Workspace packages explicitly permitted to declare their own `"version"` field. */
  workspaceVersions: WorkspaceVersionsDeclarationSchema.optional(),
  /** The document blocks this repository defines, and the places where its program shows documents. */
  documentBlocks: DocumentBlocksDeclarationSchema.optional(),
  /** Opt-in: the scripts documents and comments are written in. */
  proseScripts: ProseScriptsSchema.optional(),
  /** Retired with the exceptions it listed; read only to be refused with the way out. */
  englishText: z.unknown().optional(),
  /** Declarative dependency pins with mandatory reasons, enforced by quality checks and `devkit deps upgrade`. */
  dependencies: DependenciesPolicySchema.optional(),
  /** Optional opt-in strict-signal boundaries for external readers and collectors. */
  strictSignals: StrictSignalsProfileSchema.optional(),
  /** Optional opt-in physical boundary confining AI provider SDKs, URLs and model heuristics to declared gatewayPaths. */
  aiProviders: AiProvidersPolicySchema.optional(),
  /**
   * Repository-relative path to a newline-delimited private-names dictionary file inside a
   * private (`own-private`) workspace, automatically picked up when scanning its paired public
   * or client source checkout.
   */
  privateNames: RepositoryRelativePathSchema.optional(),
  /** Message catalogs whose locales must hold the same keys. */
  i18n: I18nDeclarationSchema.optional(),
  biomeProfile: BiomeProfileSchema.optional(),
  /** Why this repository takes no lint profile; without it and without a profile `check` refuses. */
  noBiomeProfile: z.string().min(1).regex(/\S/).optional(),
  boundaries: RepositoryBoundariesSchema.optional(),
  /**
   * When the research header began being owed here.
   *
   * The form itself comes from the suite — the kinds, the three states, which
   * field each kind owes — because a repository declaring the vocabulary itself
   * is a second copy of it that drifts on the first edit. What a repository
   * declares is the date, for the same reason every other requirement here
   * takes one: a corpus written before the form is history, and a rule with no
   * boundary reaches back over it and gets reverted by whoever runs it first.
   *
   * A repository declaring none still gets the form and still gets counted: the
   * checker names how many documents need marking rather than failing, so
   * adopting the rule is a decision somebody makes rather than an ambush.
   */
  researchSince: RuleSinceSchema.optional(),
  /**
   * The IANA zone `stamp` writes this repository's documents in, ahead of the owner file.
   *
   * Declared by a corpus that keeps a convention of its own rather than the place of whoever
   * writes it. Whether this runtime reads the zone is judged by the repository's own reading
   * (`PassportSchema`), not by the catalog, which never stamps and must not lose a repository
   * over a zone name its time zone data does not know yet.
   */
  documentTimeZone: z.string().min(1).optional(),
});

const PassportShape = z.strictObject({
  /**
   * The version of this document's shape, refused by name when unknown.
   *
   * Neither file this replaces could say what it was, so a change of shape
   * would have been detected by watching a parse produce nonsense. A new name
   * starts its own count at one.
   */
  schemaVersion: z.literal(1),
  identity: PassportRepositoryIdentitySchema.strict().safeExtend({
    role: RepositoryRoleSchema.optional(),
    /** The repository named by origin when this checkout is an intentional fork. */
    originRepositoryId: RepositoryIdSchema.optional(),
    policy: RepositoryPolicySchema.optional(),
  }),
  layout: z
    .strictObject({
      documentationRoots: DeclaredDocumentationRootsSchema.optional(),
      backlogRoots: DeclaredBacklogRootsSchema.optional(),
      surfaces: z.array(RepositorySurfaceSchema).min(1).max(256).optional(),
      /** Files of rules whose quoted paths must exist; `devkit quality rule-links` checks them. */
      ruleFiles: RuleFilesDeclarationSchema.optional(),
    })
    .optional(),
  rules: PassportRulesSchema.optional(),
  domain: DeclaredDomainSchema.optional(),
  /** What the project is, in one line, and its pages. A catalog reader older than 0.337.0 refuses a passport with it. */
  about: ProjectAboutSchema.optional(),
  presentation: ProjectPresentationSchema.optional(),
  source: PairedSourceSchema.optional(),
  /**
   * Optional list of paired repositories (`owner/repo`) whose contracts or checks move
   * with this repository. A catalog reader older than 0.337.0 refuses a passport with a field
   * it does not know.
   */
  pairedRepos: z.array(PairedRepoSchema).min(1).max(32).optional(),
});

/** The fields `rules.referenceFields` declares, or the suite's when it declares none. */
function declaredReferenceFields(
  declaration: z.output<typeof PassportShape>,
): readonly string[] {
  return declaration.rules?.referenceFields === undefined
    ? DEFAULT_REFERENCE_FIELDS
    : referenceFieldValues(declaration.rules.referenceFields);
}

/**
 * The migration of a passport's retired whole order: the fields that need an entry of their own
 * in `rules.headerFields` (none means deleting the key is the whole migration) and the note the
 * repository's own reading gives. Null when the passport declares no whole order, or is not
 * shaped as a passport at all.
 */
export function retiredFieldOrderMigration(
  written: unknown,
): { owed: string[]; note: string } | null {
  const shaped = PassportShape.safeParse(written);
  if (!shaped.success || shaped.data.rules?.fieldOrder === undefined) return null;
  const context = {
    referenceFields: declaredReferenceFields(shaped.data),
    headerFields: (shaped.data.rules.headerFields ?? []).map((entry) => entry.field),
  };
  return {
    owed: retiredFieldOrderOwnFields(shaped.data.rules.fieldOrder, context),
    note: `rules.fieldOrder ${retiredFieldOrderMessage(shaped.data.rules.fieldOrder, context)}`,
  };
}

/**
 * The repository's own reading: the shared refusals, plus what only the repository that wrote
 * the declaration is told — an entry that repeats a reference field, and the retired whole order.
 */
export const PassportSchema = PassportShape.superRefine((declaration, context) => {
  refinePassport(declaration, context);
  /*
   * A client's source repository must not carry an internal "client-source" label in its own
   * passport: client-source classification belongs exclusively in `source.policy` of the paired
   * private workspace passport. Checked here (the repository's own reading) while
   * `PassportCatalogSchema` stays tolerant across a one-release migration window so unmigrated
   * client repositories do not drop out of fleet catalogs.
   */
  if (
    declaration.source === undefined &&
    declaration.identity.policy === 'client-source'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['identity', 'policy'],
      message:
        'cannot be client-source in a client repository passport; omit identity.policy here and declare source.policy "client-source" only in the paired private workspace passport',
    });
  }
  if (
    declaration.rules?.privateNames !== undefined &&
    declaration.identity.policy !== 'own-private'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['rules', 'privateNames'],
      message:
        'cannot be declared in a public or client repository passport; keep private-names dictionaries in the paired own-private workspace or in $XDG_CONFIG_HOME/devkit/private-names.txt',
    });
  }
  /*
   * An unreadable zone refuses the passport where it is declared: a stamp that fell through to
   * the owner file would put the owner's zone into exactly the repository that declared its own.
   */
  const zone = declaration.rules?.documentTimeZone;
  const zoneProblem = zone === undefined ? null : timeZoneProblem(zone);
  if (zoneProblem !== null)
    context.addIssue({
      code: 'custom',
      path: ['rules', 'documentTimeZone'],
      message: zoneProblem,
    });
  const refinement = identityRefinementProblem(declaration.rules ?? {});
  if (refinement !== null)
    context.addIssue({
      code: 'custom',
      path: ['rules', refinement.field],
      message: refinement.message,
    });
  const referenceFields = declaredReferenceFields(declaration);
  const headerFields = declaration.rules?.headerFields ?? [];
  headerFields.forEach(({ field }, index) => {
    if (!referenceFields.includes(field) || DEFAULT_FIELD_ORDER.includes(field)) return;
    context.addIssue({
      code: 'custom',
      path: ['rules', 'headerFields', index, 'field'],
      message: `${field} is declared in rules.referenceFields, which already places it beside the references; remove the entry`,
    });
  });
  declaration.rules?.requiredFields?.forEach((required, index) => {
    if (!repeatsSuiteRequirement(required)) return;
    context.addIssue({
      code: 'custom',
      path: ['rules', 'requiredFields', index, 'field'],
      message: `${required.field} ${isReplacedTaskField(required.field) ? 'is a field of closed tasks only: an open one says it in description' : 'is required of every task by the suite'}; remove the entry, or let \`devkit quality backlog --write\` remove it`,
    });
  });
  if (
    declaration.rules?.requiredSections !== undefined &&
    declaration.rules.vocabulary === undefined
  )
    context.addIssue({
      code: 'custom',
      path: ['rules', 'requiredSections'],
      message:
        'needs rules.vocabulary, which says how the headings of these sections are written',
    });
  if (declaration.rules?.englishText !== undefined)
    context.addIssue({
      code: 'custom',
      path: ['rules', 'englishText'],
      message:
        'is retired: delete the key; a repository that wants its documents and comments in one script declares rules.proseScripts, such as ["Latin"]',
    });
  if (declaration.rules?.fieldOrder === undefined) return;
  context.addIssue({
    code: 'custom',
    path: ['rules', 'fieldOrder'],
    message: retiredFieldOrderMessage(declaration.rules.fieldOrder, {
      referenceFields,
      headerFields: headerFields.map((entry) => entry.field),
    }),
  });
});

export type Passport = z.infer<typeof PassportSchema>;

const CatalogShape = PassportShape.safeExtend({
  rules: PassportRulesSchema.omit({
    fieldOrder: true,
    headerFields: true,
    englishText: true,
  })
    .safeExtend({
      headerFields: z
        .array(z.looseObject({ field: z.string(), reason: z.string() }))
        .optional(),
    })
    .loose()
    .optional(),
});

/** The sections that only show a project: nothing is found, named or judged by them. */
const SHOWN_SECTIONS: readonly PropertyKey[] = ['about', 'presentation'];

/**
 * What was written, without what a catalog passes over: the keys this version does not know,
 * wherever they stand, and a section that only shows the project when it is written wrong.
 */
function asCatalogReads(written: unknown): unknown {
  const issues = CatalogShape.safeParse(written).error?.issues ?? [];
  const unknown = issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys')
      return [{ path: issue.path, keys: issue.keys }];
    const section = issue.path[0];
    return typeof section === 'string' && SHOWN_SECTIONS.includes(section)
      ? [{ path: [], keys: [section] }]
      : [];
  });
  if (unknown.length === 0) return written;
  const known: unknown = structuredClone(written);
  for (const { path, keys } of unknown) {
    let owner = known;
    for (const step of path)
      owner =
        typeof owner === 'object' && owner !== null
          ? Reflect.get(owner, step)
          : undefined;
    if (typeof owner === 'object' && owner !== null)
      for (const key of keys) Reflect.deleteProperty(owner, key);
  }
  return known;
}

/**
 * The same declaration as an aggregator reads it: the document of a repository it does not own.
 *
 * The keys a passport may hold change with every release, and the reader that collects other
 * repositories' declarations (who a repository is, where its backlog is) is never on the release
 * of the repository it reads. Refusing a key its version has not met takes a repository out of the
 * catalog the day it updates, for nothing that reader acts on. So an unknown key is passed over,
 * whatever section it is in: a key that changed the meaning of the others would come with another
 * `schemaVersion`, and that one is refused. So is the retired `fieldOrder`, which only its own
 * repository is told to migrate.
 * `headerFields` is read for its shape alone: whether an entry repeats the suite order or a
 * reference field depends on the reader's suite, and a suite that grows must not drop a
 * repository whose declaration was right when it was written. A section that only shows the project
 * (`about`, `presentation`) and is written wrong is read as absent: a long description must not take
 * away the name of the repository and the roots of its documents. Its own check refuses it with the
 * cause. Every other key this version knows is judged exactly as the repository judges it.
 */
export const PassportCatalogSchema = z.preprocess(
  asCatalogReads,
  CatalogShape.superRefine((declaration, context) => {
    refinePassport(declaration, context, { allowLegacyClientSourcePolicy: true });
  }),
);
