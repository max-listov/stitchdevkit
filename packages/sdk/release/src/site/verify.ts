import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { type SiteCheckpoint, withSiteCheckpoint } from './checkpoint.ts';
import {
  type SitePage,
  SiteProblemSchema,
  type SiteProfile,
  type SiteReport,
} from './contract.ts';
import { SiteReader, siteText } from './http.ts';
import { readSiteInventory } from './inventory.ts';
import { checkLanguages, readSiteMetadata } from './metadata.ts';
import { checkCoverage, difference } from './report.ts';
import { SiteRefusal, type SiteScope } from './scope.ts';

function thresholds(page: SitePage, profile: SiteProfile) {
  function check(name: 'ttfbMs' | 'wireBytes' | 'htmlBytes') {
    const limit = profile.thresholds[name];
    const value = page.metrics[name];
    if (limit === undefined) return;
    if (value === null) page.issues.push(SiteProblemSchema.parse(`${name}-unknown`));
    else if (value > limit) page.issues.push(SiteProblemSchema.parse(`${name}-limit`));
  }
  check('ttfbMs');
  check('wireBytes');
  check('htmlBytes');
}

async function observe(
  reader: SiteReader,
  url: URL,
  robotsAllowed: boolean,
): Promise<SitePage> {
  const { scope } = reader;
  const page: SitePage = {
    url: sha256Hex(url.href),
    hops: [],
    status: null,
    robotsAllowed,
    seo: null,
    metrics: { ttfbMs: null, wireBytes: null, htmlBytes: null },
    issues: [],
  };
  if (robotsAllowed !== (scope.profile.robots.crawl === 'allow'))
    page.issues.push(robotsAllowed ? 'robots-allowed' : 'robots-disallowed');
  try {
    const result = await reader.get(url, page.hops);
    page.status = result.status;
    page.metrics = {
      ttfbMs: result.ttfbMs,
      wireBytes: result.wireBytes,
      htmlBytes: result.bytes.length,
    };
    if (result.status !== 200) page.issues.push('status-not-200');
    if (!/^text\/html(?:\s*;|$)/iu.test(result.headers.get('content-type') ?? '')) {
      page.issues.push('not-html');
      page.metrics.htmlBytes = null;
    } else {
      page.seo = readSiteMetadata(scope, page, siteText(result.bytes), result.headers);
    }
  } catch (cause) {
    reader.check();
    if (!(cause instanceof SiteRefusal)) throw cause;
    const issue = SiteProblemSchema.safeParse(cause.code);
    if (!issue.success) throw cause;
    page.issues.push(issue.data);
    const last = page.hops.at(-1);
    if (last && last.location === null) {
      page.status = last.status;
      page.metrics.ttfbMs = last.ttfbMs;
      page.metrics.wireBytes = last.wireBytes;
    }
  }
  if (page.hops.some((hop) => hop.status >= 300 && hop.status < 400))
    page.issues.unshift('redirect');
  thresholds(page, scope.profile);
  return page;
}

async function verifyBuild(profile: SiteProfile, directory: string) {
  if (!profile.buildFile) return;
  const current = await readBoundedRegularFile(
    path.resolve(directory, profile.buildFile),
    4096,
  );
  if (current.trim() !== profile.build) throw new SiteRefusal('build-mismatch');
}

export async function verifySite(input: {
  scope: SiteScope;
  directory: string;
  checkpoint?: SiteCheckpoint;
  signal: AbortSignal;
}): Promise<SiteReport> {
  const { scope, directory, checkpoint } = input;
  const { profile } = scope;
  const reader = new SiteReader(scope, input.signal);
  await verifyBuild(profile, directory);
  const census = await readSiteInventory(reader);
  const run = canonicalDigest({ profile, documents: census.signature });
  const comparable = canonicalDigest({
    origins: [...scope.routes.keys()].sort(),
    sitemap: scope.root.href,
    robots: profile.robots,
    languages: [...profile.languages].sort(),
    limits: profile.limits,
    thresholds: profile.thresholds,
  });
  const keys = new Set(census.pages.keys());
  const ids = [...keys].sort();
  return withSiteCheckpoint(
    checkpoint,
    run,
    census.pages,
    async ({ finished, record }) => {
      for (const page of finished.values())
        for (const hop of page.hops) scope.countTarget(hop.url);
      await mapConcurrently(ids, {
        limit: profile.limits.concurrency,
        run: async (key) => {
          reader.check();
          if (finished.has(key)) return;
          const href = census.pages.get(key);
          if (!href) throw new SiteRefusal('coverage-incomplete');
          const url = new URL(href);
          const rules = census.robots.get(url.origin);
          if (!rules) throw new SiteRefusal('robots-missing', scope.label(key));
          const page = await observe(reader, url, rules(url));
          reader.check();
          record(page);
          finished.set(key, page);
        },
      });
      reader.check();
      await census.verifyStable();
      await verifyBuild(profile, directory);
      checkLanguages(finished, profile.languages);
      const pages = [...finished.values()].sort((a, b) => a.url.localeCompare(b.url));
      const missing = scope.expected ? difference(scope.expected, keys) : [];
      const unexpected = scope.expected ? difference(keys, scope.expected) : [];
      const report: SiteReport = {
        schema: 'site-report/v1',
        build: sha256Hex(profile.build),
        profile: comparable,
        inventory: canonicalDigest(ids),
        pages,
        missing,
        unexpected,
        ok:
          missing.length === 0 &&
          unexpected.length === 0 &&
          pages.every((page) => page.issues.length === 0),
      };
      checkCoverage(report);
      reader.check();
      return report;
    },
  );
}
