import type { z } from 'zod';
import type { VocabularyDeclaration } from './document-vocabulary.ts';
import type { OwnerAcceptedHistory } from './owner-accepted-history-contract.ts';
import type { PairedRepo } from './passport-declared-schema.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import type {
  RequiredFieldSchema,
  RequiredParticipantRoleSchema,
  RequiredSection,
} from './passport-rules-schema.ts';
import { PASSPORT_FILE, type Passport } from './passport-schema.ts';
import type {
  RepositoryPolicySchema,
  RepositoryRoleSchema,
  RepositorySurfaceSchema,
} from './repository-content-contract.ts';
import {
  backlogRootValues,
  DEFAULT_BACKLOG_ROOTS,
  DEFAULT_DOCUMENTATION_ROOTS,
  DEFAULT_REFERENCE_FIELDS,
  documentationRootValues,
  headerOrder,
  referenceFieldValues,
} from './repository-layout-schema.ts';

/**
 * One formatted cross-repository reminder for declared `pairedRepos`, shared by
 * `devkit quality backlog` and `devkit quality check`.
 */
export function formatPairedReposReminder(
  pairedRepos: readonly PairedRepo[],
): string | null {
  if (pairedRepos.length === 0) return null;
  const list = pairedRepos
    .map(
      (repo) =>
        `${repo.repositoryId} (${repo.relation}${repo.policy === undefined ? '' : `, ${repo.policy}`}${repo.reason === undefined ? '' : `: ${repo.reason}`})`,
    )
    .join('; ');
  return `paired repos: ${list} — verify paired repository contracts/tests before closing`;
}

/**
 * The backlog checker's flat settings, from the sectioned declaration.
 *
 * The checker takes a flat object and keeps taking one: it is a public API, its
 * caller may be a command line, and a section means nothing to a caller passing
 * a single override. The mapping used to be free because the declaration schema
 * was *derived* from the settings schema — which is precisely why the file was
 * named after that one reader and could hold nothing else. This function is what
 * that name cost, paid once here instead of by every reader.
 *
 * Precedence belongs to the caller, field by field: an argument overrides the
 * declared field of the same name, and nothing overrides a whole section.
 */
export function backlogSettingsFromPassport(declaration: Passport): {
  repositoryKey?: string;
  backlogRoots?: readonly string[];
  documentationRoots?: readonly string[];
  referenceFields?: readonly string[];
  requiredFields?: readonly z.infer<typeof RequiredFieldSchema>[];
  requiredParticipantRoles?: readonly z.infer<typeof RequiredParticipantRoleSchema>[];
  requiredSections?: readonly RequiredSection[];
  ownerAcceptedHistory?: readonly OwnerAcceptedHistory[];
  fieldOrder?: readonly string[];
  executorProseSince?: string;
  handoverAddressSince?: string;
  implementedRoleSince?: string;
  participantIdentitySince?: string;
  participantSessionNameSince?: string;
  participantModelRequiredSince?: string;
  participantProjectSince?: string;
  participantPolicy?: Passport['identity']['policy'];
  taskBodySince?: string;
  taskEvidenceSince?: string;
  maxInProgressPerAddress?: number;
  outboxRecipientPolicies?: Readonly<
    Record<string, z.infer<typeof RepositoryPolicySchema>>
  >;
  sourceRepository?: {
    repositoryId: string;
    policy: z.infer<typeof RepositoryPolicySchema>;
    documentationRoot?: string;
  };
  pairedRepos?: readonly PairedRepo[];
  rawArtifactRegistry?: string;
  vocabulary?: VocabularyDeclaration;
} {
  const layout = declaration.layout;
  const rules = declaration.rules;
  const participantPolicy = declaredRepositoryPolicy(declaration);
  return {
    repositoryKey: declaration.identity.repositoryId,
    ...(participantPolicy ? { participantPolicy } : {}),
    ...(declaration.source
      ? {
          sourceRepository: {
            repositoryId: declaration.source.repositoryId,
            policy: declaration.source.policy,
            documentationRoot: declaration.source.documentationRoot,
          },
        }
      : {}),
    ...(declaration.pairedRepos ? { pairedRepos: declaration.pairedRepos } : {}),
    ...(layout?.backlogRoots
      ? { backlogRoots: backlogRootValues(layout.backlogRoots) }
      : {}),
    ...(layout?.documentationRoots
      ? { documentationRoots: documentationRootValues(layout.documentationRoots) }
      : {}),
    ...(rules?.referenceFields
      ? { referenceFields: referenceFieldValues(rules.referenceFields) }
      : {}),

    ...(rules?.requiredFields ? { requiredFields: rules.requiredFields } : {}),
    ...(rules?.requiredSections ? { requiredSections: rules.requiredSections } : {}),
    ...(rules?.ownerAcceptedHistory
      ? { ownerAcceptedHistory: rules.ownerAcceptedHistory }
      : {}),
    ...(rules?.requiredParticipantRoles
      ? { requiredParticipantRoles: rules.requiredParticipantRoles }
      : {}),
    ...(rules?.headerFields ? { fieldOrder: headerOrder(rules.headerFields) } : {}),
    ...(rules?.executorProseSince
      ? { executorProseSince: rules.executorProseSince }
      : {}),
    ...(rules?.implementedRoleSince
      ? { implementedRoleSince: rules.implementedRoleSince }
      : {}),
    ...(rules?.handoverAddressSince
      ? { handoverAddressSince: rules.handoverAddressSince }
      : {}),
    ...(rules?.taskBodySince ? { taskBodySince: rules.taskBodySince } : {}),
    ...(rules?.taskEvidenceSince ? { taskEvidenceSince: rules.taskEvidenceSince } : {}),
    ...(rules?.maxInProgressPerAddress === undefined
      ? {}
      : { maxInProgressPerAddress: rules.maxInProgressPerAddress }),
    ...(rules?.outboxRecipientPolicies
      ? { outboxRecipientPolicies: rules.outboxRecipientPolicies }
      : {}),
    ...(rules?.rawArtifactRegistry
      ? { rawArtifactRegistry: rules.rawArtifactRegistry }
      : {}),
    ...(rules?.participantIdentitySince
      ? { participantIdentitySince: rules.participantIdentitySince }
      : {}),
    ...(rules?.participantSessionNameSince
      ? { participantSessionNameSince: rules.participantSessionNameSince }
      : {}),
    ...(rules?.participantModelRequiredSince
      ? { participantModelRequiredSince: rules.participantModelRequiredSince }
      : {}),
    ...(rules?.participantProjectSince
      ? { participantProjectSince: rules.participantProjectSince }
      : {}),
    ...(rules?.vocabulary === undefined ? {} : { vocabulary: rules.vocabulary }),
  };
}

/**
 * The declared lists, collapsed and defaulted, for whoever only wants the values.
 *
 * A declaration carries each list in one of two shapes — the plain array, or
 * `{ values, reason }` when a repository pins a value on purpose — and absent
 * means the shipped default. Collapsing that is three lines, which is exactly
 * why every consumer writes it, and one of them wrote it as
 * `'values' in value ? value.values : value`. That is wrong in a way nothing
 * reports: an array has `values` too, it is the iterator, so an ordinary list
 * takes the object branch and expands into a function. The failure lands in the
 * consumer's build rather than in a refusal that names it.
 *
 * So the collapse ships once, here, rather than being reimplemented by everyone
 * who reads a declaration.
 */
export function declaredLayout(declaration: Passport): {
  documentationRoots: string[];
  backlogRoots: string[];
  referenceFields: string[];
  fieldOrder: string[];
} {
  const layout = declaration.layout;
  const rules = declaration.rules;
  return {
    documentationRoots:
      layout?.documentationRoots === undefined
        ? [...DEFAULT_DOCUMENTATION_ROOTS]
        : documentationRootValues(layout.documentationRoots),
    backlogRoots:
      layout?.backlogRoots === undefined
        ? [...DEFAULT_BACKLOG_ROOTS]
        : backlogRootValues(layout.backlogRoots),
    referenceFields:
      rules?.referenceFields === undefined
        ? [...DEFAULT_REFERENCE_FIELDS]
        : referenceFieldValues(rules.referenceFields),
    fieldOrder: headerOrder(rules?.headerFields),
  };
}

/**
 * The content inspector's declaration, from the sectioned one.
 *
 * That inspector needs facts a small repository has no reason to state — how far
 * its content may travel, and every surface classified — so they are optional in
 * the declaration and demanded here, by the one reader that cannot work without
 * them. Refusing at the reader rather than in the schema is what lets a
 * repository declare only its backlog rules and still be a valid declaration.
 */
export function repositoryContentFromPassport(
  declaration: Passport,
  resolved?: {
    backlogRoots?: readonly string[];
    policy?: z.infer<typeof RepositoryPolicySchema>;
  },
): {
  schemaVersion: 1;
  repositoryId: string;
  role: z.infer<typeof RepositoryRoleSchema>;
  policy: z.infer<typeof RepositoryPolicySchema>;
  documentationRoots: string[];
  backlogRoots: string[];
  surfaces: z.infer<typeof RepositorySurfaceSchema>[];
} {
  const { repositoryId } = declaration.identity;
  const role = declaration.source === undefined ? 'source' : 'private-workspace';
  const declaredPolicy = declaredRepositoryPolicy(declaration);
  if (
    resolved?.policy !== undefined &&
    declaredPolicy !== undefined &&
    resolved.policy !== declaredPolicy
  ) {
    throw new Error(
      `supplied policy ${resolved.policy} disagrees with ${declaredPolicy} declared in ${PASSPORT_FILE}`,
    );
  }
  const policy = declaredPolicy ?? resolved?.policy;
  /*
   * The two roots are not demanded, and the version that demanded them shipped a
   * contradiction: the schema refuses `["docs"]` as a copy of the default while
   * this reader refused the declaration that omitted it, so a repository whose
   * roots are the defaults — the repository the defaults exist for — had no
   * legal way to write the file. Its only way through was `{ values, reason }`
   * around the default with «otherwise the inspector refuses» as the reason,
   * which turns a record of a deliberate choice into a toll. A consumer paid it
   * in three repositories before saying so.
   *
   * A default is an answer, so this reader takes it the way every other reader
   * here already does. What stays demanded is what has no default: the policy
   * that says how far content may travel, and the surfaces that say what each
   * path is. Neither can be guessed, and guessing either is the failure this
   * inspector exists to prevent. A caller inspecting a client source whose own
   * passport omits `identity.policy` supplies `policy` explicitly (for example
   * from the paired private workspace's `source.policy`).
   */
  const missing = [
    policy === undefined ? 'identity.policy' : null,
    declaration.layout?.surfaces === undefined ? 'layout.surfaces' : null,
  ].filter((field): field is string => field !== null);
  if (missing.length > 0 || policy === undefined) {
    const policyHint =
      policy === undefined
        ? ' (or an explicit policy supplied by the caller when the passport omits identity.policy)'
        : '';
    throw new Error(
      `inspecting repository content needs ${missing.join(', ')} in ${PASSPORT_FILE}${policyHint}`,
    );
  }
  /*
   * A private working half whose content may travel is a contradiction. This
   * used to be checked by a second declaration schema, and moving the reader
   * without moving the schema is how its sibling rule below was lost.
   */
  if (role === 'private-workspace' && policy !== 'own-private') {
    throw new Error(
      `identity.role private-workspace requires identity.policy own-private in ${PASSPORT_FILE}`,
    );
  }
  /*
   * One path is classified once. Two entries for one path is not a preference
   * between them — the reader takes whichever comes first, so a repository could
   * call one directory deliverable and internal at once and be told it conforms.
   * Measured on the live path before this moved here.
   */
  const surfaces = declaration.layout?.surfaces ?? [];
  const duplicated = surfaces
    .map((surface) => surface.path)
    .filter((path, index, paths) => paths.indexOf(path) !== index);
  if (duplicated.length > 0) {
    throw new Error(
      `layout.surfaces classifies ${[...new Set(duplicated)].sort().join(', ')} more than once in ${PASSPORT_FILE}; one path is classified once`,
    );
  }
  return {
    schemaVersion: 1,
    repositoryId,
    role,
    policy,
    documentationRoots:
      declaration.layout?.documentationRoots === undefined
        ? [...DEFAULT_DOCUMENTATION_ROOTS]
        : documentationRootValues(declaration.layout.documentationRoots),
    backlogRoots:
      resolved?.backlogRoots === undefined
        ? declaration.layout?.backlogRoots === undefined
          ? [...DEFAULT_BACKLOG_ROOTS]
          : backlogRootValues(declaration.layout.backlogRoots)
        : [...resolved.backlogRoots],
    surfaces: [...(declaration.layout?.surfaces ?? [])],
  };
}
