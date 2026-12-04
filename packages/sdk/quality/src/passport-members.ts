import type { z } from 'zod';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import type { Passport } from './passport-schema.ts';
import type {
  RepositoryPolicySchema,
  RepositoryRoleSchema,
} from './repository-content-contract.ts';
import {
  DEFAULT_DOCUMENTATION_ROOTS,
  documentationRootValues,
} from './repository-layout-schema.ts';

/**
 * What a repository says about itself, in the one file it writes.
 *
 * A repository used to say it twice. `.backlog-contract.json` carried the
 * repository's key and the fields its tasks owe; `quality.config.json` carried
 * a repository id, a role, the same documentation and backlog roots, rule
 * adoption and boundaries. The overlap was not incidental — `repositoryKey` and
 * `repositoryId` were one fact under two spellings, and one of the two files
 * even held the refusal for a declared root that does not exist while the
 * other's readers had no such check.
 *
 * Both files were named after the tool that read them, and that is what
 * produced the split: a document called "backlog contract" cannot hold
 * identity, so identity went elsewhere, and whatever both readers needed ended
 * up in both. A consumer wanting "what is this repository" then read two files
 * and reconciled two spellings — or gave up and kept a third copy in a registry
 * of other people's repositories, maintained by hand and wrong exactly when
 * everyone is busy.
 *
 * So the question this file answers is "what is this repository", and the
 * readers are its consumers rather than its owners. Nothing here knows which
 * repositories or products exist: keys are opaque, membership is the aggregating
 * consumer's question, and this module refuses shapes, never names.
 */

/* Schemas and constants live in `passport-schema`; this module reads and derives. */

export type DeclaredRepositoryMember = {
  repositoryId: string;
  role?: z.infer<typeof RepositoryRoleSchema>;
  policy?: z.infer<typeof RepositoryPolicySchema>;
  documentationRoot?: string;
};

/**
 * What part one declaration says this repository plays.
 *
 * Declared when it is declared, inferred otherwise — and the inference has only
 * ever had two answers, because the shape of a declaration can only say "I have a
 * source half" or "I do not". A stand the product is checked against and a
 * companion the product uses are neither, and inferring `source` for them told an
 * aggregator that one product had several sources.
 */
export function declaredRepositoryRole(
  declaration: Passport,
): z.infer<typeof RepositoryRoleSchema> {
  return (
    declaration.identity.role ??
    (declaration.source === undefined ? 'source' : 'private-workspace')
  );
}

/**
 * Whether two repositories claim to be the source of one product.
 *
 * A decision over the set a consumer holds, never a registry: no repository can
 * answer it about itself, because the second claimant is by definition somewhere
 * else. Membership is `identity.project`, and only the repositories whose role is
 * `source` count — a stand and a companion name the product they belong to on
 * purpose, and counting them was the reason the two roles exist.
 */
export function conflictingProductSources(declarations: readonly Passport[]): string[] {
  const byProduct = new Map<string, string[]>();
  for (const declaration of declarations) {
    const product = declaration.identity.project;
    if (product === undefined) continue;
    if (declaredRepositoryRole(declaration) !== 'source') continue;
    byProduct.set(product, [
      ...new Set([...(byProduct.get(product) ?? []), declaration.identity.repositoryId]),
    ]);
  }
  return [...byProduct.entries()].flatMap(([product, repositories]) => {
    const sources = [...repositories].sort();
    return sources.length > 1
      ? [
          `product ${product} is sourced by ${sources.join(', ')}; one product has one source, and a stand or a companion says so with identity.role`,
        ]
      : [];
  });
}

/** The repositories named by one declaration, including a private half's source pair. */
export function repositoryMembersFromPassport(
  declaration: Passport,
): DeclaredRepositoryMember[] {
  const ownRole = declaredRepositoryRole(declaration);
  const ownPolicy = declaredRepositoryPolicy(declaration);
  const sourceMembers: DeclaredRepositoryMember[] =
    declaration.source === undefined
      ? []
      : [
          {
            repositoryId: declaration.source.repositoryId,
            role: 'source',
            policy: declaration.source.policy,
            documentationRoot: declaration.source.documentationRoot,
          },
        ];
  return [
    {
      repositoryId: declaration.identity.repositoryId,
      role: ownRole,
      ...(ownPolicy === undefined ? {} : { policy: ownPolicy }),
    },
    ...sourceMembers,
  ];
}

/**
 * Where two declarations about one source disagree.
 *
 * This is not a question a repository can answer about itself — rule one of what
 * may be declared is that a declaration describes its own repository and never
 * another. So the conflict is decided by whoever holds every declaration, and
 * this package supplies the decision rather than the registry: a pure function
 * over the set the consumer already has.
 *
 * Two private halves naming one source is a conflict, because a pair is a
 * relation between two and the second claim erases the first.
 *
 * A paired source that also declares itself is not. That refusal shipped first
 * and this repository was its own counterexample within the hour: the source
 * half is public, and its declaration is where `quality:policy` reads the rule
 * adoption and the import boundaries it compiles into a linter configuration.
 * Deleting it to satisfy the pair would take the source's own gate down with
 * it, and the pair block cannot hold those rules instead — they are read in the
 * source checkout, by the source's own tools, and the private half is not there.
 *
 * The two documents answer different questions. The pair block says what an
 * aggregator needs about a source it will never open: key, policy, where its
 * documentation lives. The source's own file says what its tools need. Both may
 * exist; what may not is a disagreement about the facts they share, because
 * then the aggregator and the checkout describe two different repositories
 * under one key and neither of them looks wrong alone.
 */
export function conflictingPairedSources(declarations: readonly Passport[]): string[] {
  const bySource = new Map<string, string[]>();
  for (const declaration of declarations) {
    const source = declaration.source;
    if (source === undefined) continue;
    bySource.set(source.repositoryId, [
      ...new Set([
        ...(bySource.get(source.repositoryId) ?? []),
        declaration.identity.repositoryId,
      ]),
    ]);
  }
  const byId = new Map(
    declarations.map((declaration) => [declaration.identity.repositoryId, declaration]),
  );
  return [...bySource.entries()].flatMap(([source, repositories]) => {
    const carriers = [...repositories].sort();
    if (carriers.length > 1) {
      return [
        `source ${source} is paired by ${carriers.join(', ')}; one source is declared by one private half`,
      ];
    }
    const own = byId.get(source);
    if (own === undefined) return [];
    const pair = declarations.find(
      (declaration) => declaration.source?.repositoryId === source,
    )?.source;
    if (pair === undefined) return [];
    const carrier = carriers.join(', ');
    const disagreements: string[] = [];
    const ownPolicy = declaredRepositoryPolicy(own);
    if (ownPolicy !== undefined && ownPolicy !== pair.policy) {
      disagreements.push(
        `source ${source} declares policy ${ownPolicy} while ${carrier} pairs it as ${pair.policy}; one repository has one policy`,
      );
    }
    const ownRoots = documentationRootValues(
      own.layout?.documentationRoots ?? [...DEFAULT_DOCUMENTATION_ROOTS],
    );
    if (!ownRoots.includes(pair.documentationRoot)) {
      disagreements.push(
        `source ${source} documents itself in ${ownRoots.join(', ')} while ${carrier} pairs it at ${pair.documentationRoot}; the aggregator would read a root the checkout does not keep`,
      );
    }
    return disagreements;
  });
}
