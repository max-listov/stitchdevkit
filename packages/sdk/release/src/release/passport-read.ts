import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ProjectPresentationSchema } from '../../../quality/src/passport-presentation-schema.ts';
import { CodedError } from '../../../src/coded-error.ts';
import {
  NotApplicableReasonSchema,
  type PlacementNotApplicable,
  PlacementNotApplicableSchema,
} from '../contract/placement-applicability.ts';

/**
 * The document a repository writes about itself, read here for the few fields a release needs.
 *
 * The file and its full schema belong to Quality (`quality/src/passport.ts`). Both are modules of
 * one package now, so the reason for a second reader is no longer a package boundary: it is what the
 * reader promises. Quality's reader validates the whole document — layout, rules, policy, the
 * presentation asset, the repository's git identity — and refuses it on any finding, which is right for a gate and wrong here: a release asks
 * which repository it came out of, and must not be refused because the same document carries a
 * rule that is unrelated to that answer. The node multicall binary compiles from this engine, and
 * the full schema would put the whole passport parser into it to read a few fields.
 *
 * So what is written here is deliberately the smallest thing that can be: the file name and the
 * field paths it answers, with no layout, rules or policy understood; the one section it reads by
 * Quality's own schema, `presentation`, comes from a module that holds that section alone. What keeps the two in step is not care —
 * it is `a-release-names-its-repository.test.ts`, which reads the same declaration through both
 * and fails if they ever disagree.
 *
 * Read as JSON and not as JSONC, which is the one narrowing: Quality strips comments, this does
 * not, and a commented declaration is refused by name here rather than read differently.
 */
export const RELEASE_PASSPORT_FILE = '.passport.json';

const DeclaredRepositoryKeySchema = z.object({
  identity: z.object({ repositoryId: z.string().min(1).max(200) }),
});

/**
 * Which repository this release came out of, asked of the release itself.
 *
 * Read from the prepared release tree rather than from `project.repositoryRoot`,
 * and that is the point of the choice: a consumer's repository root is frequently
 * a bare git directory, which has no working files to declare anything, while the
 * prepared tree is the exact checkout of the commit being released. So the answer
 * is bound to the release's own sha instead of to whatever the source checkout
 * happens to hold at activation time — and the two derivations that must agree,
 * materialization and the activation assertion, read the same bytes by
 * construction.
 *
 * Nothing is substituted when the file is missing. The deployment identity's
 * `projectId` is the name of the release's project, not a repository, and handing
 * that over as a repository key is precisely the guess this field exists to
 * remove.
 */
/**
 * The passport's bytes, once, for every field this package reads out of it.
 *
 * Two readers of one file would be two answers about whether it exists, and the
 * refusals a caller sees for an absent or unreadable document are the same
 * refusals whichever field was being asked for.
 */
function readReleasePassportJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(
      `runtime-manifest-repository-undeclared: ${file} is absent, so this release cannot say which repository it came out of. Declare it as identity.repositoryId; the release will not substitute the project name.`,
    );
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `runtime-manifest-repository-unreadable: ${file} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Validate the same repository identity before a release tree exists. */
function repositoryIdFromPassport(written: unknown, file: string): string {
  const parsed = DeclaredRepositoryKeySchema.safeParse(written);
  if (!parsed.success) {
    throw new Error(
      `runtime-manifest-repository-undeclared: ${file} declares no identity.repositoryId, so this release cannot say which repository it came out of.`,
    );
  }
  return parsed.data.identity.repositoryId;
}

/**
 * A domain the product placed on a node: the name, the role that answers on it
 * and, for a product that already runs, the port it is served on today.
 *
 * The passport is the only place this is written. It used to be written wherever
 * anybody needed it — duplicated across env files, process configs, release probes,
 * hand-written nginx trees and CLI flags — and a fact in nine files is a fact that
 * disagrees with itself the first time one of them is edited.
 *
 * Read here for the same reason the repository key is, and with the same
 * narrowing: the node's multicall binary compiles from this engine, so this
 * package may not import the package that owns the document. The gate that holds
 * the two readers to one answer covers these fields too.
 */
export type DeclaredPlacement = {
  domain: string;
  environment: string;
  target: string;
  /**
   * The port the passport says the role already serves this name on, or null.
   *
   * Never where a route points: a route takes the port the node issued. Read only so the first
   * release of a deployment the node holds no reservation for adopts the port it is served on,
   * instead of moving a running product to a new one.
   */
  servedPort: number | null;
};

/*
 * Loose on purpose, twice over. A site may carry fields this reader has no
 * business knowing — the owner's schema is the authority on what a passport may
 * say — and a site may be a name with no placement at all, which is a complete
 * declaration for a redirect, an alias or a client's own server.
 */
const DeclaredSiteReadSchema = z.looseObject({
  domain: z.string().min(1),
  environment: z.string().min(1),
  target: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65_535).optional(),
});
const DeclaredSitesReadSchema = z.looseObject({
  domain: z.looseObject({ sites: z.array(DeclaredSiteReadSchema).optional() }).optional(),
});

const SiteNamesSchema = z
  .looseObject({
    domain: z.looseObject({ sites: z.array(z.looseObject({ domain: z.string() })) }),
  })
  .optional();

/** The place a refusal is about, with the domain of the site named when the path points into one. */
function issueLocation(written: unknown, path: readonly PropertyKey[]): string {
  const location = path.join('.') || '<root>';
  const index = path[0] === 'domain' && path[1] === 'sites' ? path[2] : undefined;
  if (typeof index !== 'number') return location;
  const site = SiteNamesSchema.safeParse(written);
  const domain = site.success ? site.data?.domain.sites[index]?.domain : undefined;
  return domain === undefined ? location : `${location} (site ${domain})`;
}

/**
 * Every placement this release declares, in every environment it names.
 *
 * Unfiltered, because the caller that knows which environment is being released
 * is the one that resolved the deployment's identity — and a reader that took the
 * environment as an argument would answer "no placements" for a typo in it, which
 * is the silence this whole field exists to remove. One passport serves production
 * and development alike: the halves that differ are two rows in one list.
 *
 * A site's port is read as the port the product is served on today, for the node to adopt on
 * the first release; the route never points at it, it takes the port the node issued.
 */
export function readReleasePlacements(releaseRoot: string): DeclaredPlacement[] {
  const file = path.join(releaseRoot, RELEASE_PASSPORT_FILE);
  return placementsFromPassport(readReleasePassportJson(file), file);
}

export interface PassportSiteFilter {
  environment?: string | undefined;
  target?: string | undefined;
  /**
   * Exclude `www.<apex>` redirect aliases when `<apex>` is declared for the same
   * `(environment, target)` pair. Defaults to `true`.
   */
  canonicalOnly?: boolean | undefined;
}

export interface PassportSiteTargetFilter {
  environment: string;
  target: string;
}

const EMBEDDED_PASSPORT_LABEL = '<embedded .passport.json>';

/**
 * Either a repository/release directory path containing `.passport.json` on disk, or an already
 * loaded passport JSON object (for example, statically imported so `Bun.build` inlines it into a
 * standalone bundle that executes on a remote node without `.passport.json` on disk).
 */
export type PassportSiteSource = string | Readonly<Record<string, unknown>>;

function passportSiteSourceLabel(source: PassportSiteSource): string {
  return typeof source === 'string'
    ? path.join(source, RELEASE_PASSPORT_FILE)
    : EMBEDDED_PASSPORT_LABEL;
}

function resolvePassportSitePlacements(source: PassportSiteSource): {
  readonly label: string;
  readonly placements: DeclaredPlacement[];
} {
  if (typeof source === 'string') {
    return {
      label: path.join(source, RELEASE_PASSPORT_FILE),
      placements: readReleasePlacements(source),
    };
  }
  return {
    label: EMBEDDED_PASSPORT_LABEL,
    placements: placementsFromPassport(source, EMBEDDED_PASSPORT_LABEL),
  };
}

export function filterCanonicalPlacements<
  T extends { domain: string; environment: string; target: string },
>(placements: readonly T[]): T[] {
  const byTarget = new Map<string, Set<string>>();
  for (const placement of placements) {
    const key = `${placement.environment}\0${placement.target}`;
    let domains = byTarget.get(key);
    if (!domains) {
      domains = new Set();
      byTarget.set(key, domains);
    }
    domains.add(placement.domain.toLowerCase());
  }
  return placements.filter((placement) => {
    const lower = placement.domain.toLowerCase();
    if (!lower.startsWith('www.')) return true;
    const apex = lower.slice(4);
    if (apex.length === 0) return true;
    const key = `${placement.environment}\0${placement.target}`;
    return !byTarget.get(key)?.has(apex);
  });
}

/**
 * Read placed site domains from `.passport.json` on disk or an embedded passport object,
 * optionally filtering by `environment` and `target`.
 *
 * When `canonicalOnly` is true (the default), a `www.<apex>` redirect alias is excluded whenever
 * `<apex>` is placed on the same `(environment, target)` pair.
 */
export function passportSiteDomains(
  source: PassportSiteSource,
  filter?: PassportSiteFilter,
): string[] {
  const matched = resolvePassportSitePlacements(source).placements.filter(
    (placement) =>
      (filter?.environment === undefined ||
        placement.environment === filter.environment) &&
      (filter?.target === undefined || placement.target === filter.target),
  );
  const canonicalOnly = filter?.canonicalOnly ?? true;
  const kept = canonicalOnly ? filterCanonicalPlacements(matched) : matched;
  return [...new Set(kept.map((placement) => placement.domain))].sort();
}

/**
 * Return the single canonical site domain placed for `(environment, target)` in `.passport.json`
 * or an embedded passport object. Throws a `CodedError` when zero or multiple canonical domains
 * match.
 */
export function requirePassportSiteDomain(
  source: PassportSiteSource,
  filter: PassportSiteTargetFilter,
): string {
  const domains = passportSiteDomains(source, {
    environment: filter.environment,
    target: filter.target,
    canonicalOnly: true,
  });
  const label = passportSiteSourceLabel(source);
  const [domain] = domains;
  if (domain === undefined) {
    throw new CodedError(
      'passport-site-domain-missing',
      `passport-site-domain-missing: ${label} declares no site for environment "${filter.environment}" and target "${filter.target}"`,
    );
  }
  if (domains.length > 1) {
    throw new CodedError(
      'passport-site-domain-ambiguous',
      `passport-site-domain-ambiguous: ${label} declares multiple canonical sites for environment "${filter.environment}" and target "${filter.target}": ${domains.join(', ')}`,
    );
  }
  return domain;
}

/**
 * Return the single canonical site port placed for `(environment, target)` in `.passport.json`
 * or an embedded passport object. Throws a `CodedError` when zero or multiple distinct ports
 * match.
 */
export function requirePassportSitePort(
  source: PassportSiteSource,
  filter: PassportSiteTargetFilter,
): number {
  const { label, placements } = resolvePassportSitePlacements(source);
  const matched = placements.filter(
    (placement) =>
      placement.environment === filter.environment && placement.target === filter.target,
  );
  const canonical = filterCanonicalPlacements(matched);
  const ports = [
    ...new Set(
      canonical
        .map((placement) => placement.servedPort)
        .filter((port): port is number => port !== null),
    ),
  ].sort((left, right) => left - right);
  const [port] = ports;
  if (port === undefined) {
    throw new CodedError(
      'passport-site-port-missing',
      `passport-site-port-missing: ${label} declares no site port for environment "${filter.environment}" and target "${filter.target}"`,
    );
  }
  if (ports.length > 1) {
    throw new CodedError(
      'passport-site-port-ambiguous',
      `passport-site-port-ambiguous: ${label} declares multiple site ports for environment "${filter.environment}" and target "${filter.target}": ${ports.join(', ')}`,
    );
  }
  return port;
}

/**
 * The same answer from bytes somebody else fetched.
 *
 * The reservation is filed before a release tree exists, so the engine reads the
 * passport of the exact commit out of the repository instead — the same bytes by
 * construction, because both are the content of one sha. One parser, so the two
 * cannot come to different conclusions about the same document.
 */
export function placementsFromPassport(
  written: unknown,
  file: string,
): DeclaredPlacement[] {
  const parsed = DeclaredSitesReadSchema.safeParse(written);
  if (!parsed.success)
    throw new Error(
      `runtime-route-placement-unreadable: ${file} declares domain.sites in a shape this release cannot read: ${parsed.error.issues
        .map((issue) => `${issueLocation(written, issue.path)}: ${issue.message}`)
        .join('; ')}`,
    );
  const placements: DeclaredPlacement[] = [];
  for (const site of parsed.data.domain?.sites ?? []) {
    if (site.target === undefined) {
      if (site.port !== undefined)
        throw new Error(
          `runtime-route-placement-unreadable: ${file} gives ${site.domain} port ${site.port} and no target, and a port with no role tells the node nothing to adopt it for. Name the role as target, or delete port`,
        );
      continue;
    }
    placements.push({
      domain: site.domain,
      environment: site.environment,
      target: site.target,
      servedPort: site.port ?? null,
    });
  }
  return placements;
}

/*
 * Loose about everything around it, strict about the one field: a reason that is not a
 * string is a declaration this reader would otherwise drop, and dropping it turns "does not
 * apply" back into the empty place it was written to fill.
 */
const DeclaredNotApplicableReadSchema = z.looseObject({
  domain: z
    .looseObject({
      placement: z
        .looseObject({
          ports: z.looseObject({ notApplicable: NotApplicableReasonSchema }).optional(),
          routes: z.looseObject({ notApplicable: NotApplicableReasonSchema }).optional(),
        })
        .optional(),
    })
    .optional(),
});

/** The halves of its placement this release's passport declares absent, with the reasons. */
function notApplicableFromPassport(
  written: unknown,
  file: string,
): PlacementNotApplicable {
  const parsed = DeclaredNotApplicableReadSchema.safeParse(written);
  if (!parsed.success)
    throw new Error(
      `runtime-route-placement-unreadable: ${file} declares domain.placement in a shape this release cannot read: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    );
  const placement = parsed.data.domain?.placement;
  return PlacementNotApplicableSchema.parse({
    ...(placement?.ports ? { ports: placement.ports.notApplicable } : {}),
    ...(placement?.routes ? { routes: placement.routes.notApplicable } : {}),
  });
}

/** What a release tree's passport says about where it lives: one read for every field. */
type ReleasePassportFacts = {
  repositoryId: string;
  placements: DeclaredPlacement[];
  notApplicable: PlacementNotApplicable;
};

export function passportFacts(written: unknown, file: string): ReleasePassportFacts {
  return {
    repositoryId: repositoryIdFromPassport(written, file),
    placements: placementsFromPassport(written, file),
    notApplicable: notApplicableFromPassport(written, file),
  };
}

export function readReleasePassportFacts(releaseRoot: string): ReleasePassportFacts {
  const file = path.join(releaseRoot, RELEASE_PASSPORT_FILE);
  return passportFacts(readReleasePassportJson(file), file);
}

const DeclaredPresentationSchema = z.object({
  presentation: ProjectPresentationSchema.optional(),
});

/** What a release looks like by its own passport: an icon token, a picture's path, or neither. */
export type ReleasePresentation =
  | { status: 'absent' }
  | { status: 'declared'; icon: string | null; asset: string | null }
  | { status: 'unreadable' };

/**
 * The `presentation` of a passport, read for the face of the release and never for its identity.
 *
 * It never throws: a picture a node cannot read is not a reason to read the release wrongly, so a
 * section Quality's `ProjectPresentationSchema` refuses is `unreadable` and the caller shows no
 * presentation. The schema is Quality's own, imported as a schema module alone, without the
 * passport's parser.
 */
export function presentationFromPassport(written: unknown): ReleasePresentation {
  const parsed = DeclaredPresentationSchema.safeParse(written);
  if (!parsed.success) return { status: 'unreadable' };
  const presentation = parsed.data.presentation;
  if (presentation === undefined) return { status: 'absent' };
  return {
    status: 'declared',
    icon: presentation.icon ?? null,
    asset: presentation.asset ?? null,
  };
}
