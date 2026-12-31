import { z } from 'zod';
import type { BacklogStage } from './backlog-reference.ts';
import { VocabularyDeclarationSchema } from './document-vocabulary.ts';
import type { AcceptedHistoricalFinding } from './owner-accepted-history.ts';
import { OwnerAcceptedHistorySchema } from './owner-accepted-history-contract.ts';
import type { ParticipantIdentityAudit } from './participant-identity-audit.ts';
import { WipLimitSchema } from './participant-identity-refinements.ts';
import { type PairedRepo, PairedRepoSchema } from './passport-declared-schema.ts';
import {
  OutboxRecipientKeySchema,
  RequiredFieldSchema,
  RequiredParticipantRoleSchema,
  RequiredSectionSchema,
  type RequirementBasis,
  RuleSinceSchema,
} from './passport-rules-schema.ts';
import {
  RepositoryPolicySchema,
  RepositoryRelativePathSchema,
} from './repository-content-contract.ts';
import type { BacklogRootExpansion } from './repository-layout.ts';
import {
  DEFAULT_BACKLOG_ROOTS,
  DEFAULT_DOCUMENTATION_ROOTS,
  DEFAULT_FIELD_ORDER,
  DEFAULT_REFERENCE_FIELDS,
  RepositoryRootPatternSchema,
} from './repository-layout-schema.ts';
import {
  type RelationDocument,
  RelationDocumentSchema,
  type TaskRelationGraph,
} from './task-relation-graph.ts';

/**
 * What a caller may ask of a backlog, and what the answer is shaped like.
 *
 * The settings and the report are the contract between this checker and
 * everything that runs it, so they are the one part of it a reader should be
 * able to open without meeting an implementation. Every lane below imports the
 * finding type from here rather than describing its own, which is what keeps
 * ten lanes producing one kind of answer.
 */

export const BacklogContractInputSchema = z.strictObject({
  root: z.string().min(1),
  /** Directories holding stage subdirectories. Repository-relative. */
  /**
   * Directories holding stage subdirectories. Repository-relative.
   *
   * An empty list is a statement and not a mistake: this repository keeps no
   * backlog. It used to be refused here while the declaration accepted it, so
   * one field meant two things depending on which reader saw it — a repository
   * could declare it, have its content inspected, and then meet `Too small` from
   * the checker with no word about the declaration.
   */
  backlogRoots: z.array(RepositoryRootPatternSchema).default([...DEFAULT_BACKLOG_ROOTS]),
  /** Directories whose markdown is subject to the contract. */
  documentationRoots: z
    .array(RepositoryRootPatternSchema)
    .min(1)
    .default([...DEFAULT_DOCUMENTATION_ROOTS]),
  /**
   * Frontmatter fields whose value is a list of references.
   *
   * Which fields carry references is a convention the writing repository owns,
   * so it is supplied rather than compiled in — the same reason keys are
   * opaque. The default names the two the corpus actually uses; a repository
   * with a third passes all three.
   */
  referenceFields: z
    .array(z.string().regex(/^[A-Za-z][\w-]*$/))
    .min(1)
    .default([...DEFAULT_REFERENCE_FIELDS]),
  /**
   * Every frontmatter field a task may carry, in the order it is read.
   *
   * One list answers both questions at once: a field outside it is one nobody
   * declared, and a field out of place is a header nobody arranged.
   *
   * It defaults to the shipped convention rather than to silence. Optional, it
   * checked nothing anywhere — a repository either typed the whole convention
   * by hand or was told nothing at all, and being told nothing is the shape the
   * superseded declaration files were refused for: a green run over rules that
   * do not exist. A passport derives it with `headerOrder`: the suite order and
   * the fields the repository adds after it.
   */
  fieldOrder: z
    .array(z.string().regex(/^[A-Za-z][\w-]*$/))
    .min(1)
    .default([...DEFAULT_FIELD_ORDER]),
  /**
   * The hour from which a signature written as prose is refused.
   *
   * The conversion is mechanical everywhere and is offered everywhere, so a
   * repository migrates its history with one `--write`. What the threshold
   * governs is only whether an unconverted record fails: before it the finding
   * is named and counted without failing, after it the record is refused. A
   * repository that has not declared one is never failed by history it has not
   * chosen to migrate yet.
   *
   * It is set to the hour of the release that carries the migration and never
   * backdated: at day precision an honest `since: today` reaches back over work
   * written the same morning, which is the retroactivity a threshold exists to
   * prevent.
   */
  executorProseSince: RuleSinceSchema.optional(),
  /**
   * The hour from which a handover that names no address is refused.
   *
   * Unlike the prose signature this one has no repair: the sender's address is a
   * fact the receiving side must not invent, and a closed record is immutable.
   * So before the hour the record is named without failing, and a repository
   * that has declared no hour is never failed by a handover it cannot fix.
   */
  handoverAddressSince: RuleSinceSchema.optional(),
  implementedRoleSince: RuleSinceSchema.optional(),
  participantIdentitySince: RuleSinceSchema.optional(),
  participantSessionNameSince: RuleSinceSchema.optional(),
  participantModelRequiredSince: RuleSinceSchema.optional(),
  participantProjectSince: RuleSinceSchema.optional(),
  participantPolicy: RepositoryPolicySchema.optional(),
  rawArtifactRegistry: RepositoryRelativePathSchema.optional(),
  /**
   * The hour from which a task body owes the plan-and-acceptance form.
   *
   * The form binds work taken on after the hour: a task whose `created` or any
   * journal entry falls at or after it. A record written wholly before it keeps
   * the words it was closed with and gets no finding from these rules, and a
   * repository that declared no hour has adopted no form.
   */
  taskBodySince: RuleSinceSchema.optional(),
  /**
   * The hour from which ticked items and transfers owe mechanical evidence checks
   * (`false-checkbox-evidence`, `evidence-paths-exist`, `broken-transfer-target`,
   * `copy-paste-evidence` and working-tree `edited-after-completed` warnings).
   */
  taskEvidenceSince: RuleSinceSchema.optional(),
  /** The vocabulary task bodies are written in (`rules.vocabulary`); owed wherever a body is read. */
  vocabulary: VocabularyDeclarationSchema.optional(),
  /** What the owner is called, from the owner file: an open item may not wait for the owner to look. */
  ownerNames: z.array(z.string().trim().min(1)).optional(),
  /**
   * Maximum active `in-progress/` tasks per executor; `wip-limit-exceeded` runs only when it
   * is declared. A board is the current state of work rather than a dated record, so the
   * declaration itself is the opt-in: no default limit reaches a repository that chose none.
   */
  maxInProgressPerAddress: WipLimitSchema.optional(),
  /** Visibility policy per outbox recipient folder (`docs/outbox/<recipient>/`). */
  outboxRecipientPolicies: z
    .record(OutboxRecipientKeySchema, RepositoryPolicySchema)
    .optional(),
  /** Paired source repository declared in `.passport.json#source`, when present. */
  sourceRepository: z
    .strictObject({
      repositoryId: z.string().min(1),
      policy: RepositoryPolicySchema,
      documentationRoot: RepositoryRelativePathSchema.optional(),
    })
    .optional(),
  /** Paired repositories declared in `.passport.json#pairedRepos`, when present. */
  pairedRepos: z.array(PairedRepoSchema).optional(),
  /**
   * Where the paired source repository (`sourceRepository`) is checked out, when it is not the
   * sibling directory named after it. The source files a task cites are checked there.
   */
  sourceCheckout: z.string().min(1).optional(),
  /**
   * The repository keys that exist, when the caller holds a registry.
   *
   * Absent and empty are different answers and both are meant. Absent says no
   * registry was supplied and every key is accepted, which is what a single
   * repository checking itself can honestly do. An empty array says a registry
   * was supplied and holds nothing, so every keyed reference is unissued.
   *
   * Membership is not resolution. A keyed reference is still never followed —
   * the repository it names is elsewhere, and reporting it unreachable would
   * report the limits of this checkout as a defect in the document. But
   * identity is issued by a registry rather than claimed by a reference, so a
   * caller that holds the registry can be told when a reference claims an
   * identity nobody issued. Without it the claim is silently believed:
   * `Base:2026-09-01-a.md` reads as a task in a repository keyed `Base`, and a
   * URL in a reference field reads as a document in a repository keyed
   * `https`. Both parse, neither exists, and nothing said so.
   */
  registeredKeys: z.array(z.string().min(1)).optional(),
  /**
   * This repository's own registry key, when the caller knows it.
   *
   * Only one question needs it: a requester that names the repository the task
   * already lives in is writing what the reader knows, the same tautology as
   * `owner: <this repo>`. Without the key the question cannot be asked, so it
   * is not asked.
   */
  repositoryKey: z.string().min(1).optional(),
  /** Additional repository catalogs, supplied by a federated reader, not guessed from disk. */
  relationDocuments: z.array(RelationDocumentSchema).optional(),
  completeRelationRepositories: z.array(z.string().min(1)).optional(),
  /**
   * Fields this repository requires, each from the date it began requiring it.
   *
   * Which fields are mandatory is the repository's statement, not this
   * package's assumption — it no more decides that a repository is private and
   * therefore owes `participants` than it decides which registry keys exist.
   * That is also how the public boundary holds without being hardwired: a
   * public repository declares no requirement, and nothing needs to know why.
   *
   * A requirement introduced today cannot be owed by work written before it.
   * Whoever authored a task six months ago cannot be recovered and no repair is
   * mechanically true, so the requirement carries the `created` date it begins
   * at — and the report prints the threshold it applied, because `created` is
   * written by hand and a green run must say what it looked at.
   */
  /**
   * Fields this repository requires, each from the date it began requiring it.
   *
   * The shapes live with the declaration rather than here, because the
   * repository states them and this function merely applies them. Deriving the
   * declaration from these settings is what once made this file the only place
   * a repository could speak, and named it after the one reader that listened.
   */
  requiredFields: z.array(RequiredFieldSchema).optional(),
  /** Sections a live task must have, each from the date it began. */
  requiredSections: z.array(RequiredSectionSchema).optional(),
  /** Roles the `participants` log must carry, each from the date it began. */
  requiredParticipantRoles: z.array(RequiredParticipantRoleSchema).optional(),
  ownerAcceptedHistory: z.array(OwnerAcceptedHistorySchema).optional(),
});

export type BacklogContractInput = z.input<typeof BacklogContractInputSchema>;

/**
 * The settings as the lanes meet them, after parsing applied every default.
 *
 * Distinct from the input type on purpose: a caller may omit `referenceFields`,
 * and a lane may not wonder whether it is there. The difference is one `z.input`
 * against one `z.output`, and reading the wrong one is how a lane grows a
 * `?? DEFAULT` that silently disagrees with the schema's own default.
 */
export type BacklogContractSettings = z.output<typeof BacklogContractInputSchema>;

export const BacklogFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  token: z.string(),
  reason: z.string().min(1),
  hint: z.string().min(1),
  /** Present when the repair is mechanical; absent when it needs a decision. */
  repairable: z.boolean(),
});

export type BacklogFinding = z.infer<typeof BacklogFindingSchema>;

export type BacklogContractReport = {
  readonly relationDocuments: readonly RelationDocument[];
  readonly taskRelations: TaskRelationGraph;
  readonly participantIdentity: ParticipantIdentityAudit;
  readonly findings: readonly BacklogFinding[];
  /** Non-blocking warnings such as working-tree edits to code cited by closed tasks. */
  readonly warnings: readonly BacklogFinding[];
  readonly rawFindings: readonly BacklogFinding[];
  readonly ownerAcceptedHistory: readonly AcceptedHistoricalFinding[];
  /**
   * Findings no owner of this backlog can settle, because every record they
   * name is closed.
   *
   * "Needs a decision" promises that a decision exists to be made. One
   * consumer's only finding was a drift between two spellings of one executor
   * where both records were in `done/` — nobody may edit either, so no
   * decision lands anywhere and the count would have read as outstanding work
   * forever. That is the same failure this file already answers for prose in
   * closed records: a finding nobody may act on is a gate that can only be
   * ignored, and a permanently red gate teaches a reader to stop reading it.
   *
   * So they are lifted out of `findings` and printed as their own class. The
   * test is a property of the pair rather than of a stage: a single-file
   * finding inside `done/` — a `status` that contradicts its directory — is a
   * statement that is wrong *now* and can be corrected in place, while a
   * disagreement between two closed records is history, and history is not
   * work.
   *
   * One closed side is enough. A spelling carried only by closed records is
   * stranded: the pair can be made to agree only by rewriting the live records
   * to match a spelling that can no longer be corrected. The consumer who
   * found this had normalised their open records to the right spelling, and
   * the wrong one — an address from another system, frozen in `done/` — left a
   * finding demanding a decision they had already made correctly. The
   * available repair wrote a falsehood, which is not a repair. The same shape
   * follows every deliberate rename, so the alternative was a finding that
   * every renaming project carries forever.
   */
  readonly unsettleable: readonly BacklogFinding[];
  /**
   * Stage paths found in the prose of closed records, counted and not judged.
   *
   * They are deliberately not findings: a closed record is immutable, and a
   * finding nobody may act on is a gate that can only be ignored. But a count
   * of zero and a class nobody looked at read the same in a report, which is
   * the whole failure this contract keeps finding elsewhere. So the number is
   * printed — six of them sat behind one consumer's green, two already dead.
   */
  readonly unexaminedProseInClosedRecords: number;
  /**
   * Of those, the ones whose target sits in a stage it can still leave.
   *
   * `done` is terminal: a path from a closed record to a closed record cannot
   * rot, because the file it names will not move again. A path to `inbox`,
   * `planned` or `in-progress` is a different thing wearing the same shape —
   * it is alive today and dies at the target's next move, inside a record
   * nobody may edit. A consumer measured their own three and found all of them
   * harmless, then found the two that mattered were the ones pointing at
   * non-terminal stages.
   */
  readonly unexaminedProseStillMoving: number;
  /**
   * Of those, the ones whose target has already left the stage the path names.
   *
   * The worst of the three states and the one a stage-only reading hides: the
   * path is dead as a path — the file is not there — while the name still
   * resolves, so it reads as alive. Classifying by the stage written in the
   * path answers where the target was, not where it is; this asks the backlog.
   */
  readonly unexaminedProseAlreadyRotted: number;
  /**
   * Of those, the ones naming a task this backlog does not hold at all.
   *
   * The third state, and it was nearly swallowed: the first version of this
   * count skipped an unresolvable name, so it was inside the total and in
   * neither half — a gap of exactly the kind the total exists to close.
   */
  readonly unexaminedProseDead: number;
  /**
   * Of those, the ones whose name is a pattern rather than a file.
   *
   * `inbox/2026-06-02-*.md` never resolved and never will; counting it with
   * the lost sends a reader looking for a task that did not exist.
   */
  readonly unexaminedProsePatterns: number;
  /**
   * Local items noted outside actionable `findings`: `unsettleable`, `warnings`,
   * `ownerAcceptedHistory` and `unexaminedProseInClosedRecords`.
   *
   * Valid cross-repository references outside this checkout's visibility boundary are reported
   * separately in `externalRelations` rather than mixed into local debt, so receiving a foreign
   * handoff never inflates a repository's local debt count.
   */
  readonly outsideFindings: number;
  /** Valid cross-repository relation edges outside this checkout's complete repository catalog. */
  readonly externalRelations: number;
  /**
   * Journals below every `authored` threshold that name a contributor and no
   * author — the mark a converted one-line source leaves.
   *
   * Not a finding: nothing failed, and the requirement was never meant to
   * reach there. But a conversion lands exactly there by construction — it is
   * applied to what already exists, and what already exists predates the
   * threshold — so a report that stays silent is silent about the one place
   * this defect can be. The number is the only thing that says the conversion
   * cost something.
   */
  readonly authorlessJournals: number;
  /**
   * Whether any requirement asks for `authored` at all.
   *
   * The count above means two different things without it: below a declared
   * threshold, or in a repository that never asked. Both are honest and only
   * one of them is work.
   */
  readonly authoredRequirementDeclared: boolean;
  /**
   * Signatures still written as one string rather than as fields.
   *
   * Counted and named, never failed. Eighteen of them cannot be split without
   * inventing a harness, so a finding would burn red forever — and a red that
   * can only be ignored teaches ignoring the next real one.
   */
  readonly proseExecutors: number;
  /** Where the checker came from, when that is not the tree it checked. */
  readonly checkerOrigin: string;
  /** The requirements applied, so a green report says what it looked at. */
  readonly appliedRequirements: readonly {
    field: string;
    since: string;
    basis: RequirementBasis;
    reason?: string;
  }[];
  /**
   * Whether the repository told the checker its own registry key.
   *
   * Three questions need it — a requester naming an unissued key, a requester
   * naming this repository, an implementation repository naming this
   * repository — and without it none of them is asked. A consumer met exactly
   * that: the tautology in their tasks was real, and their run would have been
   * silent about it whatever the value, because they had declared no key. The
   * checker knew it could not ask and said nothing, which is the state this
   * report exists to refuse.
   */
  readonly repositoryKeyDeclared: boolean;
  /** Pattern declarations and the concrete backlog roots they covered. */
  readonly backlogRootExpansions: readonly BacklogRootExpansion[];
  /** Distinct directories containing a task that the canonical stage catalog cannot read. */
  readonly unknownStageFolders: number;
  /** Number of directory `roots` declared in `rawArtifactRegistry` that backlog intentionally does not exempt. */
  readonly rawArtifactRegistryRootsIgnored: number;
  /** Paired repositories declared in `.passport.json#pairedRepos` for cross-repo reminders. */
  readonly pairedRepos: readonly PairedRepo[];
  /** Repository-relative file → repaired contents, for the files that changed. */
  readonly repairs: ReadonlyMap<string, string>;
  /** Exact inspected bytes, paired with each proposed repair. */
  readonly repairOriginals: ReadonlyMap<string, string>;
  readonly tasks: ReadonlyMap<string, readonly BacklogStage[]>;
};
