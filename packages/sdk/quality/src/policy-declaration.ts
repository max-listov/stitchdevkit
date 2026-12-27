import type { z } from 'zod';
import { readPassport } from './passport.ts';
import type {
  AiProvidersPolicySchema,
  BiomeProfileSchema,
  RepositoryBoundariesSchema,
} from './passport-rules-schema.ts';
import { PASSPORT_FILE, type Passport } from './passport-schema.ts';
import { SEMANTIC_RULES } from './semantic-rule-registry.ts';

/**
 * The lint policy, as the materialiser needs it.
 *
 * Rule adoption and boundaries used to live in a file of their own, named after
 * this package. They are statements a repository makes about itself, so they
 * moved into the one document that carries those; what is left here is the view
 * this reader wants, built from that document rather than parsed from a second
 * one.
 *
 * It is a type and not a schema on purpose. The declaration is validated where
 * it is read; validating a projection of it again would be a second opinion
 * about the same bytes, free to disagree with the first.
 */
export type PolicyDeclaration = {
  readonly biomeProfile: z.infer<typeof BiomeProfileSchema>;
  /** Rule file name to the reason it is deferred; every other shipped rule applies. */
  readonly deferred: Readonly<Record<string, string>>;
  readonly boundaries: z.infer<typeof RepositoryBoundariesSchema>;
  /** Opt-in physical AI provider boundary (`rules.aiProviders`), when declared by the repository. */
  readonly aiProviders?: z.infer<typeof AiProvidersPolicySchema>;
  /** Repository-relative paths declared in `rules.scan.outside`, exempted from opt-in `aiProviders` checks. */
  readonly scanOutside?: readonly string[];
};

const NO_BOUNDARIES: z.infer<typeof RepositoryBoundariesSchema> = {
  uiPrimitives: [],
  mcpAdapter: [],
  apiPathPrefix: null,
};

/**
 * The policy a repository declared, or nothing when it declared none.
 *
 * "Declared no policy" and "declared an empty one" are different answers and the
 * difference is load-bearing: a repository that states only its backlog rules
 * has no lint policy, and mapping it to an empty one made `quality update` grade
 * it against a materialised plugin set it never asked for — refusing a
 * repository over a `.devkit/plugins` that does not exist. Absence is a legal
 * state of this document and stays one.
 */
export function policyFromDeclaration(declaration: Passport): PolicyDeclaration | null {
  const rules = declaration.rules;
  if (
    rules?.deferred === undefined &&
    rules?.boundaries === undefined &&
    rules?.biomeProfile === undefined &&
    rules?.aiProviders === undefined
  )
    return null;
  if (rules?.biomeProfile === undefined) {
    throw new Error(
      `${PASSPORT_FILE} declares repository policy without rules.biomeProfile. Choose core or strict.`,
    );
  }
  const scanOutside = rules?.scan?.outside?.map((entry) => entry.path);
  return {
    biomeProfile: rules.biomeProfile,
    deferred: rules?.deferred ?? {},
    boundaries: rules?.boundaries ?? NO_BOUNDARIES,
    ...(rules?.aiProviders === undefined ? {} : { aiProviders: rules.aiProviders }),
    ...(scanOutside !== undefined && scanOutside.length > 0 ? { scanOutside } : {}),
  };
}

/**
 * Reads the repository's declaration and takes the policy out of it, or fails
 * naming what to declare. There is no default: a default would be this package
 * guessing again, quietly.
 */
export async function readPolicyDeclaration(root: string): Promise<PolicyDeclaration> {
  const declaration = await readPassport(root);
  const policy = declaration === null ? null : policyFromDeclaration(declaration);
  if (policy === null) {
    throw new Error(
      `${root} declares no repository policy. Declare rules.biomeProfile (and rules.boundaries, when the project has them) in ${PASSPORT_FILE}.`,
    );
  }
  return policy;
}

const BUILTIN_DEFERRABLE_RULES = new Set(['owner-home-path']);

/**
 * A deferral must name a rule this suite ships: an unknown name is a typo that would defer
 * nothing while the declaration says otherwise.
 */
export function ruleCoverageProblems(
  declaration: PolicyDeclaration,
  shipped: string[],
): string[] {
  return Object.keys(declaration.deferred)
    .filter(
      (rule) =>
        !shipped.includes(rule) &&
        !SEMANTIC_RULES.some((entry) => entry.id === rule) &&
        !BUILTIN_DEFERRABLE_RULES.has(rule),
    )
    .map((rule) => `${rule} is not a rule this suite ships`);
}

/** Every shipped rule the repository has not deferred. */
export function adoptedRules(
  declaration: PolicyDeclaration,
  shipped: string[],
): string[] {
  return shipped.filter((rule) => !(rule in declaration.deferred)).sort();
}

export function deferredRules(declaration: PolicyDeclaration): string[] {
  return Object.keys(declaration.deferred).sort();
}
