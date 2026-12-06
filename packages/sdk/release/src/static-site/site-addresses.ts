import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import {
  RELEASE_CURRENT_LINK,
  StaticServingSchema,
} from '../contract/static-site-contract.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import { effectiveNginxServers } from '../node/nginx/nginx-effective-logging.ts';

/** The serving properties an address depends on. */
export interface SiteAddressRules {
  cleanUrls: boolean;
  immutablePrefixes: readonly string[];
  notFoundPage?: string | undefined;
}

/**
 * The addresses a page of a site answers at with 200, by the rules of the node's fragment, its
 * canonical address first.
 *
 * `location /` resolves `try_files $uri $uri.html $uri/index.html` with `cleanUrls`, and
 * `try_files $uri $uri/index.html` without; with `cleanUrls` an address ending in `.html` or
 * `/index.html` is redirected to the page's clean address and answers 301, not the page.
 * So `about/index.html` answers at `/about/` and `/about`, `about.html` at `/about` alone; without
 * `cleanUrls` `about.html` answers at `/about.html` only. `file` is relative to the served root.
 * A file under an immutable prefix or the page the server answers a missing address with is
 * not a page, and neither is anything but HTML: the assets of a build are renamed by every build.
 */
export function pageAddresses(file: string, rules: SiteAddressRules): string[] {
  const address = `/${file.split(path.sep).join('/')}`;
  if (!address.endsWith('.html')) return [];
  if (rules.notFoundPage !== undefined && address === `/${rules.notFoundPage}`) return [];
  if (rules.immutablePrefixes.some((prefix) => address.startsWith(prefix))) return [];
  if (address.endsWith('/index.html')) {
    const directory = address.slice(0, -'index.html'.length);
    const bare = directory === '/' ? [] : [directory.slice(0, -1)];
    return rules.cleanUrls ? [directory, ...bare] : [directory, ...bare, address];
  }
  return rules.cleanUrls ? [address.slice(0, -'.html'.length)] : [address];
}

/** Every address a set of pages answers at. */
export function answeredAddresses(
  files: Iterable<string>,
  rules: SiteAddressRules,
): Set<string> {
  const answered = new Set<string>();
  for (const file of files)
    for (const address of pageAddresses(file, rules)) answered.add(address);
  return answered;
}

/** The canonical address of each page: the one a link to it is written with. */
export function canonicalAddresses(
  files: Iterable<string>,
  rules: SiteAddressRules,
): string[] {
  return [
    ...new Set([...files].flatMap((file) => pageAddresses(file, rules).slice(0, 1))),
  ].sort();
}

/**
 * The serving of the static target a sealed manifest names. Only that is read: the rest of the
 * manifest is the activation's to judge, and a release sealed by another version still says how
 * its files are served.
 */
const SealedServingSchema = z.looseObject({
  targets: z.array(z.looseObject({ kind: z.string(), serving: z.unknown().optional() })),
});

/** What the node said about the pages it serves under the site's names today. */
export const ServedSitePagesSchema = z.discriminatedUnion('state', [
  /** Nothing answers for the names yet: a first site, nothing to lose. */
  z.strictObject({ state: z.literal('none') }),
  z.strictObject({
    state: z.literal('served'),
    /** Where the pages were read: the release the link names, or a hand-written server's root. */
    from: z.string().min(1),
    addresses: z.array(z.string().startsWith('/')),
  }),
  z.strictObject({ state: z.literal('unknown'), reason: z.string().min(1) }),
]);
export type ServedSitePages = z.infer<typeof ServedSitePagesSchema>;

async function htmlFilesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
}

/**
 * The canonical addresses of the pages the node serves for a site today, read where they are.
 *
 * A release the link names is read by its own sealed serving — the candidate may serve another
 * way, and its rules say nothing about what the live site answers. Before the first release the
 * names are answered, if at all, by a hand-written server: its pages are the files of the
 * directory its `root` serves, read by the candidate's rules, which is the nearest statement of
 * what the hand-written locations did. A directory nobody can read, or an nginx that does not
 * print itself, is `unknown`, never `none`.
 */
export async function servedSitePages(input: {
  runtimeRoot: string;
  domains: readonly string[];
  /** The candidate's rules, for a hand-written server that states none. */
  rules: SiteAddressRules;
  /** nginx's own view, read only when no release of the site is served yet. */
  effectiveConfig: () => Promise<{ status: 'ok'; text: string } | { status: string }>;
}): Promise<ServedSitePages> {
  try {
    const live = await orNullWhenAbsent(() =>
      realpath(path.join(input.runtimeRoot, RELEASE_CURRENT_LINK)),
    );
    if (live !== null) {
      const manifest = SealedServingSchema.parse(
        JSON.parse(
          await readFile(path.join(live, RUNTIME_MANIFEST_RELATIVE_PATH), 'utf8'),
        ),
      );
      const target = manifest.targets.find((one) => one.kind === 'static');
      if (!target)
        return {
          state: 'unknown',
          reason: `the release ${path.basename(live)} the link names serves no static target`,
        };
      const serving = StaticServingSchema.parse(target.serving);
      const root = path.join(live, serving.root);
      return {
        state: 'served',
        from: root,
        addresses: canonicalAddresses(await htmlFilesUnder(root), serving),
      };
    }
    const effective = await input.effectiveConfig();
    if (effective.status !== 'ok' || !('text' in effective))
      return {
        state: 'unknown',
        reason:
          'nginx did not print its effective configuration, so what answers for the site today cannot be read',
      };
    const servers = effectiveNginxServers(effective.text).filter((server) =>
      server.domains.some((domain) => input.domains.includes(domain)),
    );
    const directories = [...new Set(servers.flatMap((server) => server.served))];
    if (servers.length === 0) return { state: 'none' };
    if (directories.length !== 1)
      return {
        state: 'unknown',
        reason:
          directories.length === 0
            ? `the servers answering for ${input.domains.join(', ')} serve no directory the node can read pages from`
            : `the servers answering for ${input.domains.join(', ')} serve several directories: ${directories.join(', ')}`,
      };
    const root = fileURLToPath(directories[0] ?? '');
    return {
      state: 'served',
      from: root,
      addresses: canonicalAddresses(await htmlFilesUnder(root), input.rules),
    };
  } catch (error) {
    return {
      state: 'unknown',
      reason: `the pages the site serves today could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * What a candidate does to the addresses of the live site, before anything travels.
 *
 * Every page the live site answers at must answer in the candidate, at its canonical address, or
 * be declared retired. A retired address the candidate still answers at contradicts the
 * declaration and is refused; one the live site no longer answers at is only stale, and said.
 */
export function judgeSiteAddresses(input: {
  served: ServedSitePages;
  candidateFiles: Iterable<string>;
  rules: SiteAddressRules;
  retired: readonly string[];
}): { refusal: string | null; lines: string[] } {
  if (input.served.state === 'unknown')
    return {
      refusal: `site-addresses-unknown: ${input.served.reason}; a release that cannot read what the live site answers at cannot say it loses nothing`,
      lines: [],
    };
  const candidate = answeredAddresses(input.candidateFiles, input.rules);
  const pages = canonicalAddresses(input.candidateFiles, input.rules);
  const retired = new Set(input.retired);
  const contradicted = [...retired].filter((address) => candidate.has(address)).sort();
  if (contradicted.length > 0)
    return {
      refusal: `site-addresses-retired-but-served: the candidate answers at ${contradicted.join(', ')}, which the declaration retires; remove them from retiredAddresses or from the site`,
      lines: [],
    };
  if (input.served.state === 'none')
    return {
      refusal: null,
      lines: [
        `→ site addresses: nothing answers for the site yet; the candidate has ${pages.length} pages`,
      ],
    };
  const live = input.served.addresses;
  const lost = live.filter((address) => !candidate.has(address) && !retired.has(address));
  if (lost.length > 0)
    return {
      refusal: `site-addresses-lost: ${lost.length} address(es) the live site answers at are not in the candidate: ${lost.join(', ')}; restore the pages, redirect them, or declare them in retiredAddresses`,
      lines: [],
    };
  const stale = [...retired].filter((address) => !live.includes(address)).sort();
  const fresh = pages.filter((address) => !live.includes(address));
  const letGo = live.filter((address) => retired.has(address)).length;
  return {
    refusal: null,
    lines: [
      `→ site addresses: all ${live.length - letGo} pages of the live site answer in the candidate (${fresh.length} new${letGo > 0 ? `, ${letGo} retired` : ''})`,
      ...(stale.length > 0
        ? [
            `⚠ retiredAddresses names ${stale.join(', ')}, which the live site no longer answers at; the entry can go`,
          ]
        : []),
    ],
  };
}
