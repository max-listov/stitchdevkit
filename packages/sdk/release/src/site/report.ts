import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { SiteChange, SiteComparison, SitePage, SiteReport } from './contract.ts';
import { SiteRefusal } from './scope.ts';

export function difference(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  return [...left].filter((key) => !right.has(key)).sort();
}

/** Require a bijection with the census, even when neither the caller nor the profile supplied a count. */
export function checkCoverage(report: SiteReport) {
  const ids = new Set(report.pages.map((page) => page.url));
  if (
    report.pages.length === 0 ||
    ids.size !== report.pages.length ||
    canonicalDigest([...ids].sort()) !== report.inventory
  )
    throw new SiteRefusal('coverage-incomplete');
}

function changes(a: SitePage, b: SitePage) {
  const fields: SiteChange[] = [];
  const chain = (page: SitePage) =>
    page.hops.map((hop) => [hop.url, hop.status, hop.location]);
  if (a.status !== b.status || canonicalDigest(chain(a)) !== canonicalDigest(chain(b)))
    fields.push('status');
  if (
    a.robotsAllowed !== b.robotsAllowed ||
    canonicalDigest(a.seo) !== canonicalDigest(b.seo)
  )
    fields.push('seo');
  if (canonicalDigest(a.metrics) !== canonicalDigest(b.metrics)) fields.push('metrics');
  if (canonicalDigest(a.issues) !== canonicalDigest(b.issues)) fields.push('issues');
  return fields;
}

export function compareSites(before: SiteReport, after: SiteReport): SiteComparison {
  checkCoverage(before);
  checkCoverage(after);
  if (before.profile !== after.profile) throw new SiteRefusal('profiles-incompatible');
  const prior = new Map(before.pages.map((page) => [page.url, page]));
  const previous = new Set(prior.keys());
  const current = new Set(after.pages.map((page) => page.url));
  const result: SiteComparison = {
    schema: 'site-comparison/v1',
    before: before.build,
    after: after.build,
    profile: after.profile,
    added: difference(current, previous),
    removed: difference(previous, current),
    changed: [],
  };
  for (const page of after.pages) {
    const old = prior.get(page.url);
    if (!old) continue;
    const fields = changes(old, page);
    if (fields.length)
      result.changed.push({ url: page.url, fields, before: old, after: page });
  }
  return result;
}
