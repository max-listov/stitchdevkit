import type { z } from 'zod';
import type {
  DeclaredDomainSchema,
  PairedRepo,
  PairedSourceSchema,
} from './passport-declared-schema.ts';
import { PRIVATE_OFFER_FIELDS } from './passport-offer.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import type {
  RepositoryPolicySchema,
  RepositoryRoleSchema,
} from './repository-content-contract.ts';
import {
  DEFAULT_BACKLOG_ROOTS,
  DEFAULT_DOCUMENTATION_ROOTS,
  DEFAULT_REFERENCE_FIELDS,
  type DeclaredBacklogRoots,
  type DeclaredDocumentationRoots,
  type DeclaredReferenceFields,
  isUnexplainedDefault,
} from './repository-layout-schema.ts';

interface RefinablePassport {
  identity: {
    repositoryId: string;
    project?: string;
    productName?: string;
    originRepositoryId?: string;
    role?: z.infer<typeof RepositoryRoleSchema>;
    policy?: z.infer<typeof RepositoryPolicySchema>;
  };
  layout?: {
    documentationRoots?: DeclaredDocumentationRoots;
    backlogRoots?: DeclaredBacklogRoots;
  };
  rules?: {
    referenceFields?: DeclaredReferenceFields;
    biomeProfile?: unknown;
    noBiomeProfile?: string;
  };
  domain?: z.infer<typeof DeclaredDomainSchema>;
  presentation?: {
    shortName?: string;
  };
  source?: z.infer<typeof PairedSourceSchema>;
  pairedRepos?: readonly PairedRepo[];
}

/**
 * The repositories a declaration that is not private may name in `pairedRepos`.
 * Any non-private declaration (including a public source or a declaration omitting `policy`)
 * may disclose only `public-source` pairs, because naming another repository publishes it
 * alongside the declaration. During the one-release catalog migration window, legacy client
 * passports still carrying `identity.policy: "client-source"` remain allowed to name
 * `client-source` peers as well.
 */
function disclosablePairPolicies(
  declaration: RefinablePassport,
  allowLegacyClientSourcePolicy: boolean,
): readonly z.infer<typeof RepositoryPolicySchema>[] {
  if (allowLegacyClientSourcePolicy && declaration.identity.policy === 'client-source') {
    return ['public-source', 'client-source'];
  }
  return ['public-source'];
}

interface RefinePassportOptions {
  allowLegacyClientSourcePolicy?: boolean;
}

/** What both readers refuse beyond the shape: a repository and a catalog judge these alike. */
export function refinePassport(
  declaration: RefinablePassport,
  context: z.RefinementCtx,
  options: RefinePassportOptions = {},
): void {
  if (
    declaration.identity.role === 'source' ||
    declaration.identity.role === 'private-workspace'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['identity', 'role'],
      message:
        'is the role the declaration shape already answers: a declaration with a source block is the private half and one without is the source. Write role only for a part the shape cannot say — an acceptance stand or a product companion',
    });
  }
  if (declaration.identity.originRepositoryId === declaration.identity.repositoryId) {
    context.addIssue({
      code: 'custom',
      path: ['identity', 'originRepositoryId'],
      message:
        'repeats identity.repositoryId; omit it unless this checkout intentionally follows a different repository',
    });
  }
  const shortName = declaration.presentation?.shortName;
  if (shortName !== undefined) {
    const normalizedShortName = shortName.toLowerCase();
    const productName = declaration.identity.productName;
    const effectiveProject =
      declaration.identity.project ?? declaration.identity.repositoryId.split('/').at(-1);
    if (productName !== undefined && normalizedShortName === productName.toLowerCase()) {
      context.addIssue({
        code: 'custom',
        path: ['presentation', 'shortName'],
        message:
          'repeats identity.productName; omit presentation.shortName unless a distinct compact display label is needed',
      });
    } else if (
      effectiveProject !== undefined &&
      normalizedShortName === effectiveProject.toLowerCase()
    ) {
      context.addIssue({
        code: 'custom',
        path: ['presentation', 'shortName'],
        message:
          declaration.identity.project !== undefined
            ? 'repeats identity.project; omit presentation.shortName unless a distinct compact display label is needed'
            : 'repeats the repository project key; declare identity.project and identity.productName for a display name, or omit presentation.shortName',
      });
    }
  }
  if (
    declaration.rules?.noBiomeProfile !== undefined &&
    declaration.rules.biomeProfile !== undefined
  )
    context.addIssue({
      code: 'custom',
      path: ['rules', 'noBiomeProfile'],
      message: 'declines the profile rules.biomeProfile declares; keep one of the two',
    });
  const defaults = [
    {
      path: ['layout', 'documentationRoots'],
      value: declaration.layout?.documentationRoots,
      expected: DEFAULT_DOCUMENTATION_ROOTS,
    },
    {
      path: ['layout', 'backlogRoots'],
      value: declaration.layout?.backlogRoots,
      expected: DEFAULT_BACKLOG_ROOTS,
    },
    {
      path: ['rules', 'referenceFields'],
      value: declaration.rules?.referenceFields,
      expected: DEFAULT_REFERENCE_FIELDS,
    },
  ];
  for (const item of defaults) {
    if (item.value === undefined || !isUnexplainedDefault(item.value, item.expected)) {
      continue;
    }
    context.addIssue({
      code: 'custom',
      path: item.path,
      message:
        'repeats the default; omit it, or declare { values, reason } when pinning that value is intentional',
    });
  }
  /*
   * An internal judgement stays out of a public source. Allowed only where the
   * declaration says it is private — its policy, or the source block that makes
   * it a private half — because an absent policy is not an answer and a guess
   * here publishes what the product thinks of itself.
   */
  const isPrivate = declaredRepositoryPolicy(declaration) === 'own-private';
  for (const field of PRIVATE_OFFER_FIELDS) {
    if (isPrivate || declaration.domain?.offer?.[field] === undefined) continue;
    context.addIssue({
      code: 'custom',
      path: ['domain', 'offer', field],
      message: `is private and this declaration is ${declaration.identity.policy ?? 'not declared private'}; write it in the product's private half (identity.policy own-private, or a declaration with a source block)`,
    });
  }
  if (declaration.source !== undefined) {
    if (declaration.source.repositoryId === declaration.identity.repositoryId) {
      context.addIssue({
        code: 'custom',
        path: ['source', 'repositoryId'],
        message: 'is this repository; a pair must name a different source repository',
      });
    }
    if (
      declaration.identity.policy !== undefined &&
      declaration.identity.policy !== 'own-private'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['identity', 'policy'],
        message: 'must be own-private when this declaration names its source pair',
      });
    }
  }
  const seenPaired = new Set<string>();
  for (const [index, paired] of (declaration.pairedRepos ?? []).entries()) {
    if (paired.repositoryId === declaration.identity.repositoryId) {
      context.addIssue({
        code: 'custom',
        path: ['pairedRepos', index, 'repositoryId'],
        message:
          'is this repository; a paired repository must name a different repository',
      });
    }
    if (seenPaired.has(paired.repositoryId)) {
      context.addIssue({
        code: 'custom',
        path: ['pairedRepos', index, 'repositoryId'],
        message: `repeats ${paired.repositoryId}, which pairedRepos already names`,
      });
    }
    seenPaired.add(paired.repositoryId);
    if (!isPrivate && paired.relation === 'private-workspace') {
      context.addIssue({
        code: 'custom',
        path: ['pairedRepos', index, 'relation'],
        message:
          'cannot disclose a private-workspace pair in a declaration that is not own-private',
      });
    }
    const disclosable = disclosablePairPolicies(
      declaration,
      options.allowLegacyClientSourcePolicy === true,
    );
    if (
      !isPrivate &&
      paired.relation !== 'private-workspace' &&
      (paired.policy === undefined || !disclosable.includes(paired.policy))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['pairedRepos', index, 'policy'],
        message:
          paired.policy === undefined
            ? `is required in a declaration that is not own-private: naming a repository discloses it, so say it is ${disclosable.join(' or ')}`
            : `cannot disclose a ${paired.policy} paired repository in a declaration that is ${declaration.identity.policy ?? 'not declared private'}; it may name only ${disclosable.join(' or ')} repositories`,
      });
    }
    if (
      declaration.source !== undefined &&
      paired.repositoryId === declaration.source.repositoryId
    ) {
      if (paired.relation !== 'source') {
        context.addIssue({
          code: 'custom',
          path: ['pairedRepos', index, 'relation'],
          message: `disagrees with source (${declaration.source.repositoryId}); its relation must be source`,
        });
      }
      if (paired.policy !== undefined && paired.policy !== declaration.source.policy) {
        context.addIssue({
          code: 'custom',
          path: ['pairedRepos', index, 'policy'],
          message: `disagrees with source.policy (${declaration.source.policy}) for ${declaration.source.repositoryId}`,
        });
      }
    }
  }
}
