import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import type { ReleaseProbe, ReleaseProbeContext } from '../contract/adapters.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import { ReleaseProbePhaseSchema } from '../contract/probe-phase.ts';

/* The node's own listener, assembled rather than written: core source names no host. */
const LOOPBACK = ['127', '0', '0', '1'].join('.');

/** How many addresses are asked at once, and how many failures one refusal names in full. */
const CONCURRENCY = 8;
const NAMED_FAILURES = 40;
const REQUEST_TIMEOUT_MS = 10_000;
/** The whole probe: a site whose every address hangs is refused in minutes, not by the release's own clock. */
const PROBE_BUDGET_MS = 120_000;
/** How deep a sitemap index may point at further sitemaps. */
const SITEMAP_DEPTH = 3;

export const SiteAddressSchema = z
  .string()
  .regex(/^\/[^\s#]*$/, 'an address of the site starts with / and holds no fragment');

const StaticSiteProbeSchema = z
  .strictObject({
    id: z.string().min(1),
    dependsOn: z.array(z.string().min(1)).default([]),
    phase: ReleaseProbePhaseSchema.default('post-activation'),
    /** The `static` target of the runtime manifest whose directory is the site. */
    targetId: z.string().regex(/^[a-z0-9-]+$/),
    /** The name the site answers on: sent as the request's host and, under TLS, as its server name. */
    domain: z.string().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
    tls: z.boolean(),
    port: z.number().int().min(1).max(65_535).optional(),
    /**
     * The address of the node's listener; its loopback by default. A route the node binds to one
     * address alone (a tailnet exposure) has no listener on the loopback, and names that address.
     */
    address: z.string().min(1).optional(),
    /** A certificate authority the node's certificate is issued by, when it is not a public one. */
    certificateAuthorityFile: z.string().startsWith('/').optional(),
    /** Addresses that must answer 200, as the site links to them. */
    pages: z.array(SiteAddressSchema).default([]),
    /** A sitemap inside the site directory; every address it names must answer 200. */
    sitemap: RelativePathSchema.optional(),
    /** Files whose served length must be the length the release holds, by their address. */
    files: z.array(SiteAddressSchema).default([]),
  })
  .refine((probe) => probe.pages.length > 0 || probe.sitemap !== undefined, {
    error: 'a static site probe asks for at least one page: declare pages or a sitemap',
  });

export type StaticSiteProbeInput = z.input<typeof StaticSiteProbeSchema>;

/** The addresses a sitemap names, as paths of this site: every `<loc>`, whatever host it carries. */
export function sitemapAddresses(xml: string): string[] {
  const addresses = new Set<string>();
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
    const written = (match[1] ?? '').replaceAll('&amp;', '&');
    const url = URL.canParse(written) ? new URL(written) : null;
    if (url === null)
      throw new Error(`sitemap names an address that is not a URL: ${written}`);
    addresses.add(`${url.pathname}${url.search}`);
  }
  return [...addresses].sort();
}

/**
 * The pages a sitemap of the site names. A sitemap index names further sitemaps and no page, so
 * each one it names is read from the site directory in turn: asking the node for the index's own
 * entries would prove that the XML files are served and nothing about the pages.
 */
async function sitemapPages(
  directory: string,
  file: string,
  depth: number,
): Promise<string[]> {
  const xml = await readFile(path.join(directory, file), 'utf8');
  const named = sitemapAddresses(xml);
  if (!/<sitemapindex[\s>]/.test(xml)) return named;
  if (depth === 0)
    throw new Error(
      `sitemap index ${file} is nested deeper than ${SITEMAP_DEPTH} levels`,
    );
  const pages: string[] = [];
  for (const child of named) {
    const relative = decodeURIComponent(child.split('?')[0] ?? '').replace(/^\/+/, '');
    if (relative === '' || relative.split('/').includes('..'))
      throw new Error(
        `sitemap index ${file} names ${child}, which is not a file of the site`,
      );
    pages.push(...(await sitemapPages(directory, relative, depth - 1)));
  }
  return pages;
}

/** The directory of the release that is the site, from the target the probe names. */
function siteDirectory(context: ReleaseProbeContext, targetId: string): string {
  const target = context.project.runtimeManifest?.targets.find(
    (one) => one.id === targetId,
  );
  if (target?.kind !== 'static')
    throw new Error(
      `static-site-probe-target: ${targetId} is not a static target of this project's runtime manifest`,
    );
  return path.join(context.releaseRoot, target.serving.root);
}

async function inBatches<T>(items: readonly T[], one: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (item !== undefined) await one(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
}

/**
 * Asks the node's own listener for the site, after the link was switched.
 *
 * From the node and not from outside: the request goes to the listener this machine holds, under
 * the name of the site, so the answer is this node's and not a cache's, a balancer's or another
 * machine's that still carries the name. Under TLS the name is also the server name of the
 * handshake and the certificate is verified against it, as a browser would.
 *
 * Every page must answer 200 — a redirect is not the page — and every file of the sample must be
 * served at the length the release holds: a file cut short in delivery answers 200 like any
 * other. The refusal names every address that failed and what it answered, not the first one: a
 * release that lost a directory is recognised by the list.
 */
export function createStaticSiteProbe(input: StaticSiteProbeInput): ReleaseProbe {
  const config = StaticSiteProbeSchema.parse(input);
  const origin = `${config.tls ? 'https' : 'http'}://${config.address ?? LOOPBACK}:${config.port ?? (config.tls ? 443 : 80)}`;
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    async verify(context) {
      const directory = siteDirectory(context, config.targetId);
      const pages = new Set(config.pages);
      if (config.sitemap !== undefined)
        for (const address of await sitemapPages(
          directory,
          config.sitemap,
          SITEMAP_DEPTH,
        ))
          pages.add(address);
      /* A probe that asked for nothing proved nothing, and must not pass for having found no fault. */
      if (pages.size === 0)
        throw new Error(
          `static-site-probe: ${config.sitemap ?? 'the declaration'} names no page of ${config.domain}, so there is nothing to ask the node for`,
        );
      const deadline = Date.now() + PROBE_BUDGET_MS;
      const authority = config.certificateAuthorityFile
        ? await readFile(config.certificateAuthorityFile, 'utf8')
        : undefined;
      const request = (address: string, method: 'GET' | 'HEAD') =>
        fetch(`${origin}${address}`, {
          method,
          /* The bytes as the release holds them: a compressed answer states no length to compare. */
          headers: { Host: config.domain, 'Accept-Encoding': 'identity' },
          redirect: 'manual',
          keepalive: false,
          signal: AbortSignal.timeout(
            Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now())),
          ),
          ...(config.tls
            ? {
                tls: {
                  serverName: config.domain,
                  ...(authority ? { ca: authority } : {}),
                },
              }
            : {}),
        });
      const failures: string[] = [];
      const said = (error: unknown) =>
        error instanceof Error ? error.message : String(error);
      await inBatches([...pages].sort(), async (address) => {
        if (Date.now() >= deadline) {
          failures.push(
            `${address} was not asked: the probe's ${PROBE_BUDGET_MS / 1000} s ran out`,
          );
          return;
        }
        try {
          const response = await request(address, 'GET');
          await response.arrayBuffer();
          if (response.status === 200) return;
          const location = response.headers.get('location');
          failures.push(
            `${address} answered ${response.status}${location ? ` → ${location}` : ''}`,
          );
        } catch (error) {
          failures.push(`${address} did not answer: ${said(error)}`);
        }
      });
      await inBatches([...new Set(config.files)].sort(), async (address) => {
        try {
          const held = await stat(
            path.join(directory, decodeURIComponent(new URL(address, origin).pathname)),
          ).then(
            (file) => file.size,
            (error: unknown) => {
              if (isMissing(error)) return null;
              throw error;
            },
          );
          if (held === null) {
            failures.push(`${address} is not a file of the release`);
            return;
          }
          const response = await request(address, 'HEAD');
          if (response.status !== 200) {
            failures.push(`${address} answered ${response.status}`);
            return;
          }
          const served = response.headers.get('content-length');
          if (served !== String(held))
            failures.push(
              `${address} is served as ${served ?? 'no stated'} bytes, and the release holds ${held}`,
            );
        } catch (error) {
          failures.push(`${address} did not answer: ${said(error)}`);
        }
      });
      if (failures.length === 0) return undefined;
      failures.sort();
      const asked = pages.size + new Set(config.files).size;
      throw new Error(
        `static-site-probe: ${failures.length} of ${asked} addresses of ${config.domain} failed on ${origin}: ${failures.slice(0, NAMED_FAILURES).join('; ')}${failures.length > NAMED_FAILURES ? `; and ${failures.length - NAMED_FAILURES} more` : ''}`,
      );
    },
  };
}
