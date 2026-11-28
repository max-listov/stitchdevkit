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
     * The runtime role that answers on this name, and the port it listens on.
     *
     * A domain with a port and no role is not a placement — nothing on the node could be
     * told to listen. A role with no port is one that listens on none: files the node
     * serves itself. Which of the two a role is, the release configuration states, and the
     * release that seals the route refuses a role that runs and is given no port, and a
     * role of files that is given one.
     *
     * This is the product's wish and the node's input, not the node's answer: the
     * node reserves the declared port or refuses by naming whoever holds it, the
     * way it refuses everything else it cannot honour. Written here because a
     * domain and its port are one fact — «api.example.app in production answers on
     * 3061» — and one fact in two files is a fact that drifts. It was measured in
     * nine: two `.env` files, two PM2 ecosystems, two probes, two hand-written nginx
     * trees and a `-p` argument older than all of them.
     *
     * Both stay optional because a product may answer on a name this fleet does not
     * place: a client's own server, a redirect, a `www.` alias. Such a site names
     * itself and nothing more, and that is a complete declaration.
     */
    target: DeclaredSiteTargetSchema.optional(),
    port: DeclaredSitePortSchema.optional(),
  })
  .superRefine((site, context) => {
    /*
     * Named apart from the fields, because "one of two declared" has to say which
     * half is missing: a reader who wrote the port is looking for the word `target`.
     */
    if (site.port !== undefined && site.target === undefined)
      context.addIssue({
        code: 'custom',
        path: ['target'],
        message: `is missing: ${site.domain} names port ${site.port}, and a port with no role tells the node nothing to point at it`,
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
    const ports = new Map<string, { port: number; domain: string }>();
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
      /*
       * One role in one environment listens on one port.
       *
       * Two names for one role is ordinary — a site and its `www.` alias, an app
       * and a vanity domain — and both are served by the same listener, so both
       * carry the same number. Two different numbers under one role is not a
       * placement with two listeners: the role has one, and whichever number the
       * node reserved, the other name would point at nothing. Refused here rather
       * than at the node, because the node sees one release and this sees the
       * whole declaration.
       */
      if (site.target === undefined || site.port === undefined) continue;
      const placement = `${site.environment ?? ''} ${site.target}`;
      const first = ports.get(placement);
      if (first === undefined)
        ports.set(placement, { port: site.port, domain: site.domain });
      else if (first.port !== site.port)
        context.addIssue({
          code: 'custom',
          path: ['sites', index, 'port'],
          message: `is ${site.port}, but ${first.domain} already places ${site.target}${site.environment === undefined ? '' : ` in ${site.environment}`} on ${first.port}; one role listens on one port`,
        });
    }
    /*
     * A placed site is a port and a route at once: a name that answers on a listener. A
     * declaration that places one and says the product has neither states two facts that
     * cannot both hold.
     */
    const placed = {
      ports: (domain.sites ?? []).find((site) => site.port !== undefined),
      /* A role of files answers on a name through a route and holds no port. */
      routes: (domain.sites ?? []).find((site) => site.target !== undefined),
    };
    for (const half of ['ports', 'routes'] satisfies ('ports' | 'routes')[]) {
      const site = placed[half];
      if (site && domain.placement?.[half])
        context.addIssue({
          code: 'custom',
          path: ['placement', half],
          message: `says the product has no ${half}, but ${site.domain} is placed on ${site.target}${site.port === undefined ? '' : `:${site.port}`}`,
        });
    }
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
