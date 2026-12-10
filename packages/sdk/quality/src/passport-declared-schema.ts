import { z } from 'zod';
import { DeclaredChannelsSchema, DeclaredOfferSchema } from './passport-offer.ts';
import {
  RepositoryIdSchema,
  RepositoryPolicySchema,
  RepositoryRelativePathSchema,
  RepositoryRoleSchema,
} from './repository-content-contract.ts';

/**
 * Who the work is for, as a shape rather than a name.
 *
 * The key is opaque for the reason every key here is: nothing in this package
 * knows which clients exist, and a list of them would itself be the disclosure.
 * What the type buys is that the fact has a field instead of living as a
 * sentence in somebody else's registry, where nothing ever refused it.
 */
export const DeclaredClientSchema = z.strictObject({
  key: z.string().min(1),
  contact: z.string().min(1).optional(),
});

/**
 * What the product earns, in the three parts that were asked for.
 *
 * `accounted` is whether the bookkeeping is settled, `beneficiary` is who
 * receives it, `evidence` is what proves either. They are separate because they
 * answer separately: unaccounted profit with a named beneficiary and no evidence
 * is a real state, and prose in a foreign registry could hold it only by being
 * read carefully by a person.
 *
 * The shape stops here on purpose. Fields nobody named would be invented product
 * data, and a schema that guesses is prose again with a type annotation on it.
 */
export const DeclaredFinanceSchema = z.strictObject({
  accounted: z.boolean(),
  beneficiary: z.string().min(1),
  evidence: z.string().min(1),
});

/**
 * Where the work came from, and where the orders themselves are kept.
 *
 * `channel` was the only field and it names how the work arrives, not where it
 * is recorded: a consumer building a catalogue from declarations still had to
 * read the orders out of a file whose path lived only in its own registry. The
 * path is repository-relative for the same reason every other path here is — an
 * absolute one is a statement about somebody's machine.
 */
export const DeclaredOrderSourceSchema = z.strictObject({
  channel: z.string().min(1),
  /** The file inside this repository that holds the orders, when one does. */
  registry: RepositoryRelativePathSchema.optional(),
});

/**
 * The environment a site answers in, in the words a deployment uses.
 *
 * The form is `[a-z0-9-]+`, which is the form of a deployment's `environment`,
 * and the words are that vocabulary's words: `production`, `development`,
 * `preview-<n>`. An enum is not written here for the reason the deployment key
 * does not carry one either — `preview-7` is a real environment and no list can
 * hold the previews a node has not issued yet.
 *
 * The form is restated rather than imported because these two packages may not
 * import each other: the node's multicall binary compiles from the release
 * engine, which is what made 0.106.0 uninstallable. A gate in the release tests
 * reads one word through both and refuses to let the forms drift.
 */
export const DeclaredSiteEnvironmentSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/, {
    error:
      "is an environment in the words a deployment uses — 'production', 'development', 'preview-<n>': lowercase letters, digits and dashes",
  });

/**
 * The runtime role a site is served by, in the id the release configuration uses.
 *
 * The same vocabulary as a runtime target's `id`, and the same form, for the same
 * reason the environment's is the deployment's: this is a cross-reference into the
 * other document the product writes, and a form of its own would be a second
 * spelling of one name.
 */
export const DeclaredSiteTargetSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/, {
    error:
      'is a runtime target id — lowercase letters, digits and dashes — as the release configuration names it',
  });

/** A TCP port, in the range a listener can actually take. */
export const DeclaredSitePortSchema = z.number().int().min(1).max(65_535);

/**
 * One site the product serves, by the name it answers on.
 *
 * A hostname and nothing else: no scheme, no port, no path. Those describe how to
 * reach a service, and what is being declared is which product a name belongs to —
 * a consumer totalling the fleet's traffic joins on the host it sees in a log.
 *
 * A web page and an API are one kind here. `api.example.org` is a name
 * the product answers on, which is the whole of what this list claims; what a
 * caller expects to find at that name belongs to whoever calls it, and a
 * self-declared `kind` nobody reads would be invented product data of the sort
 * this schema refuses elsewhere.
 *
 * An object rather than a bare string because a site may later owe something more,
 * and a list of strings that has to grow becomes a second shape beside the first.
 *
 * Whether the site is a client's is not written here. It follows from
 * `domain.client` being declared at all, which is the same fact one level up — a
 * per-site flag would be a second place to say it, and the two would disagree the
 * first time one of them was edited.
 */
export const DeclaredSiteSchema = z
  .strictObject({
    domain: z
      .string()
      .min(1)
      .max(253)
      .regex(
        /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/,
        {
          error:
            'is a hostname: lowercase labels joined by dots, with no scheme, port or path — a consumer joins this against the host it reads in a log',
        },
      ),
    /**
     * The environment the site answers in; every site names one, and none is assumed.
     *
     * A product does not live in one environment: `dev.example.app` has a life of its own beside
     * `example.app`, with its own checks, so a development host is declared with its own
     * environment rather than beside the production one with nothing to tell them apart. A guessed
     * `production` is the hand-kept dictionary this list exists to remove, and it would be wrong first
     * for the development hosts this field exists to name.
     */
    environment: DeclaredSiteEnvironmentSchema,
    /**
     * The runtime role that answers on this name.
     *
     * The port that role listens on is the node's: it issues it from its range, keeps it across
     * releases and refuses a conflict by name. A site with a target and no runtime role of
     * that id is refused by the release that seals the route. Optional because a product may answer
     * on a name this fleet does not place: a client's own server, a redirect, a `www.` alias.
     */
    target: DeclaredSiteTargetSchema.optional(),
    /**
     * The port the role already serves this name on, for a product that runs today.
     *
     * Ports do not change under a running product. The first release of a deployment the node holds
     * no reservation for adopts this port when it is free or already this deployment's, and is refused
     * by the holder's name when somebody else holds it. Once the node holds the reservation, the
     * reservation is the port; a different number here is a discrepancy `apps deployment-ports`
     * names, never a move. A product nobody serves yet names no port and is issued one.
     */
    port: DeclaredSitePortSchema.optional(),
  })
  .superRefine((site, context) => {
    if (site.port !== undefined && site.target === undefined)
      context.addIssue({
        code: 'custom',
        path: ['target'],
        message: `is missing: ${site.domain} names port ${site.port}, and a port with no role tells the node nothing to adopt it for`,
      });
  });

/**
 * A half of the product's placement it does not have, and why.
 *
 * An empty place reads as "forgotten": a bot on long polling and a webhook nobody declared
 * look alike when neither declares a port. The reason is the declaration — written for a
 * reader of the fleet, who checks it against the product. The release reads the same field
 * and refuses a deployment that leaves a half neither declared nor declared absent.
 */
export const DeclaredNotApplicableSchema = z.strictObject({
  notApplicable: z.string().trim().min(1).max(500),
});

/** The halves of the placement this product declares absent: ports it listens on, routes to it. */
export const DeclaredPlacementSchema = z.strictObject({
  ports: DeclaredNotApplicableSchema.optional(),
  routes: DeclaredNotApplicableSchema.optional(),
});

/**
 * Facts about the product itself, which only a repository may hold.
 *
 * This package cannot police who carries them. A refusal here runs when a
 * checker runs, which is after the commit, and any rule keyed on a self-declared
 * field is defeated by writing that field — claiming otherwise would be a
 * guarantee the design cannot give. What is enforceable is that these values
 * never travel: the copy made for a synthetic root carries only what the
 * requirement checker needs, by naming it rather than by stripping what today's
 * author happened to think of.
 */
export const DeclaredDomainSchema = z
  .strictObject({
    client: DeclaredClientSchema.optional(),
    finance: DeclaredFinanceSchema.optional(),
    orderSource: DeclaredOrderSourceSchema.optional(),
    /**
     * The sites this product serves.
     *
     * Declared by the product because it is the product's fact, like its client
     * and its finances. A consumer totalling the fleet's traffic kept the same
     * fact as a hand-edited list of six domains, and it had already drifted:
     * one entry named a version of a product that had been superseded.
     */
    sites: z.array(DeclaredSiteSchema).min(1).max(64).optional(),
    /** The halves of the placement the product does not have; see `DeclaredPlacementSchema`. */
    placement: DeclaredPlacementSchema.optional(),
    /** How the product writes to its audience; see `passport-offer`. */
    channels: DeclaredChannelsSchema.optional(),
    /**
     * What the product sells and, in a private half only, what it is stuck on
     * and what would move it; see `passport-offer`.
     */
    offer: DeclaredOfferSchema.optional(),
  })
  .superRefine((domain, context) => {
    const seen = new Set<string>();
    for (const [index, site] of (domain.sites ?? []).entries()) {
      /*
       * A repeat is refused rather than collapsed: two entries for one host is
       * not a preference between them, and a reader that de-duplicates silently
       * hides the edit that produced them.
       *
       * Keyed on the host alone, environment included: one name answers in one
       * environment, so the same host declared twice under two environments is
       * the same mistake wearing a distinction — and a consumer joining a log on
       * that host would have to choose between two rows with nothing to choose
       * by.
       */
      if (seen.has(site.domain))
        context.addIssue({
          code: 'custom',
          path: ['sites', index, 'domain'],
          message: `repeats ${site.domain}, which this declaration already names`,
        });
      seen.add(site.domain);
    }
    /*
     * A placed site is a route: a name that answers through the node. A declaration that places
     * one and says the product has no routes states two facts that cannot both hold, and so does
     * one that says the product listens on no port and names the port a site is served on.
     */
    const routed = (domain.sites ?? []).find((site) => site.target !== undefined);
    if (routed && domain.placement?.routes)
      context.addIssue({
        code: 'custom',
        path: ['placement', 'routes'],
        message: `says the product has no routes, but ${routed.domain} is placed on ${routed.target}`,
      });
    const served = (domain.sites ?? []).find((site) => site.port !== undefined);
    if (served && domain.placement?.ports)
      context.addIssue({
        code: 'custom',
        path: ['placement', 'ports'],
        message: `says the product listens on no port, but ${served.domain} is served on port ${served.port}`,
      });
  });

/** The source half described by the private half that is allowed to know it. */
export const PairedSourceSchema = z.strictObject({
  repositoryId: RepositoryIdSchema,
  policy: RepositoryPolicySchema,
  documentationRoot: RepositoryRelativePathSchema,
});

/**
 * Another repository whose contracts, schemas or gates move in lockstep with this one.
 *
 * Uses the repository role vocabulary (`RepositoryRoleSchema`), names only an `owner/repo`
 * repository identity (never a local filesystem path), optional visibility policy and a
 * short coordination note. A `private-workspace` pair cannot carry a non-`own-private`
 * policy, and public or client declarations may never disclose a private pair.
 */
export const PairedRepoSchema = z
  .strictObject({
    repositoryId: RepositoryIdSchema.regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/,
      'paired repositoryId must be an owner/repo identifier, never a filesystem path',
    ),
    relation: RepositoryRoleSchema,
    policy: RepositoryPolicySchema.optional(),
    reason: z.string().trim().min(1).max(300).optional(),
  })
  .superRefine((paired, context) => {
    if (
      paired.relation === 'private-workspace' &&
      paired.policy !== undefined &&
      paired.policy !== 'own-private'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['policy'],
        message: 'must be own-private when relation is private-workspace',
      });
    }
  });
export type PairedRepo = z.infer<typeof PairedRepoSchema>;
