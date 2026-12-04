import type { RepositoryPolicy } from './repository-content-contract.ts';

interface PassportPolicyDeclaration {
  identity: {
    policy?: RepositoryPolicy;
  };
  source?: unknown;
}

/**
 * Effective repository policy declared by a passport.
 *
 * Explicit `identity.policy` wins; a private workspace declaration carrying a `source` block
 * without `identity.policy` defaults to `'own-private'`; a standalone declaration omitting
 * `identity.policy` returns `undefined`.
 */
export function declaredRepositoryPolicy(
  declaration: PassportPolicyDeclaration,
): RepositoryPolicy | undefined {
  return (
    declaration.identity.policy ??
    (declaration.source === undefined ? undefined : 'own-private')
  );
}
