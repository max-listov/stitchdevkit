import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ProjectPresentationSchema } from '../../../quality/src/passport-presentation-schema.ts';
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

/**
 * The name the passport left behind, named in the refusal and never read.
 *
 * A consumer upgrading the suite has a tree that still carries the old name, and
 * "the passport is absent" is true and useless there — the document is right next
 * to it. Absent for the right reason and absent because it is called something
 * else are different states, and the second one has a command that fixes it.
 */
const RENAMED_PASSPORT_FILE = '.repository.json';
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
    const renamed = path.join(path.dirname(file), RENAMED_PASSPORT_FILE);
    throw new Error(
      existsSync(renamed)
        ? `runtime-manifest-repository-undeclared: ${file} is absent, and ${renamed} is the name it replaces. Rename it — devkit-quality passport --migrate ${path.dirname(file)} — and release again; nothing inside the document changes.`
        : `runtime-manifest-repository-undeclared: ${file} is absent, so this release cannot say which repository it came out of. Declare it as identity.repositoryId; the release will not substitute the project name.`,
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
 * and the port that role listens on.
 *
 * The passport is the only place this is written. It used to be written wherever
 * anybody needed it — measured at one product as nine copies of one port number
 * (two env files, two PM2 ecosystems, two release probes, two hand-written nginx
 * trees and a `-p` argument older than all of them) and four copies of the domain
 * — and a fact in nine files is a fact that disagrees with itself the first time
 * one of them is edited.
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
  /** Null for a role that listens on no port: files the node serves. */
  port: number | null;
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
 * A port with no role is refused rather than skipped. Dropping it would be this
 * reader disagreeing with the document's owner in silence — the passport refuses
 * the same shape by name — and the failure it produces is the worst kind: a domain
 * pointing at a port nothing reserved. A role with no port is a role of files, and
 * the release that seals its route is where a role that runs is refused without one.
 */
export function readReleasePlacements(releaseRoot: string): DeclaredPlacement[] {
  const file = path.join(releaseRoot, RELEASE_PASSPORT_FILE);
  return placementsFromPassport(readReleasePassportJson(file), file);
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
    if (site.target === undefined && site.port === undefined) continue;
    if (site.target === undefined)
      throw new Error(
        `runtime-route-placement-incomplete: ${file} gives ${site.domain} port ${site.port} and no target; a port with no role tells the node nothing to point at it`,
      );
    placements.push({
      domain: site.domain,
      environment: site.environment,
      target: site.target,
      port: site.port ?? null,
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
