import { sha256Hex } from '../../../src/canonical-json.ts';
import type { SiteMetadata, SitePage, SiteProblem } from './contract.ts';
import { headerNoindex, noindex } from './robots.ts';
import { SiteRefusal, type SiteScope } from './scope.ts';

// Bun declares this constructor as a global class. Keep its binding local to the parser.
declare const HTMLRewriter: new () => HTMLRewriter;

const DEFAULT_LANGUAGE = sha256Hex('x-default');

/** HTMLRewriter presents raw attribute text, including character references. Decode once. */
function attribute(value: string | null): string {
  return (value ?? '')
    .replace(
      /&(?:#(\d+)|#x([a-f0-9]+)|amp|quot|apos|lt|gt);/giu,
      (reference, decimal: string | undefined, hex: string | undefined) => {
        switch (reference.toLowerCase()) {
          case '&amp;':
            return '&';
          case '&quot;':
            return '"';
          case '&apos;':
            return "'";
          case '&lt;':
            return '<';
          case '&gt;':
            return '>';
          default: {
            const code = decimal ? Number(decimal) : Number.parseInt(hex ?? '', 16);
            return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
          }
        }
      },
    )
    .trim();
}

/** Parse server markup only. Store identifiers and boolean decisions, never untrusted prose or attribute values. */
export function readSiteMetadata(
  scope: SiteScope,
  page: SitePage,
  text: string,
  headers: Headers,
): SiteMetadata {
  const agent = scope.profile.robots.agent.toLowerCase();
  const result: SiteMetadata = {
    canonicals: [],
    language: null,
    alternates: [],
    metaNoindex: false,
    headerNoindex: headerNoindex(headers.get('x-robots-tag'), agent),
  };
  const issues = new Set<SiteProblem>();
  let canonicalCount = 0;
  let inert = 0;
  const target = (href: string, problem: SiteProblem) => {
    try {
      return sha256Hex(scope.url(href).href);
    } catch (cause) {
      if (!(cause instanceof SiteRefusal)) throw cause;
      issues.add(problem);
      if (cause.code === 'origin-denied') issues.add(cause.code);
      return null;
    }
  };
  const parser = new HTMLRewriter()
    .on('template', {
      element(element) {
        inert++;
        element.onEndTag(() => {
          inert--;
        });
      },
    })
    .on('html,link,meta', {
      element(node) {
        if (inert) return;
        const read = (key: string) => attribute(node.getAttribute(key));
        if (node.tagName === 'html') {
          const language = read('lang').toLowerCase();
          if (language) result.language = sha256Hex(language);
        }
        if (node.tagName === 'meta') {
          const name = read('name').toLowerCase();
          if ((name === 'robots' || name === agent) && noindex(read('content')))
            result.metaNoindex = true;
        }
        if (node.tagName !== 'link') return;
        const rel = read('rel').toLowerCase().split(/\s+/u);
        if (rel.includes('canonical')) {
          canonicalCount++;
          const id = target(read('href'), 'canonical-invalid');
          if (id && result.canonicals.length < 2) result.canonicals.push(id);
          if (id && id !== page.url) issues.add('canonical-mismatch');
        }
        if (rel.includes('alternate') && node.hasAttribute('hreflang')) {
          const tag = read('hreflang').toLowerCase();
          const id = target(read('href'), 'hreflang-invalid');
          if (!id || !tag || result.alternates.length >= 65) {
            issues.add('hreflang-invalid');
            return;
          }
          const language = sha256Hex(tag);
          if (result.alternates.some((link) => link.language === language))
            issues.add('hreflang-duplicate');
          result.alternates.push({ language, url: id });
        }
      },
    });
  try {
    parser.transform(text);
  } catch (cause) {
    throw new SiteRefusal('html-invalid', undefined, cause);
  }
  if (canonicalCount === 0) issues.add('canonical-missing');
  if (canonicalCount > 1) issues.add('canonical-duplicate');
  if (scope.profile.robots.index === 'allow') {
    if (result.headerNoindex) issues.add('header-noindex');
    if (result.metaNoindex) issues.add('meta-noindex');
  } else if (!result.headerNoindex && !result.metaNoindex) issues.add('noindex-missing');
  page.issues.push(...issues);
  result.alternates.sort((a, b) => a.language.localeCompare(b.language));
  return result;
}

/** Cross-page conclusions are made after restoring all finished observations, including on resume. */
export function checkLanguages(pages: Map<string, SitePage>, languages: string[]) {
  const required = languages.map((language) => sha256Hex(language));
  for (const page of pages.values()) {
    const seo = page.seo;
    if (!seo || (!required.length && !seo.alternates.length)) continue;
    const issues = new Set(page.issues);
    if (!seo.language) issues.add('language-missing');
    else if (required.length && !required.includes(seo.language))
      issues.add('language-unexpected');
    for (const language of required)
      if (!seo.alternates.some((link) => link.language === language))
        issues.add('hreflang-missing');
    for (const link of seo.alternates) {
      const other = pages.get(link.url);
      if (!other?.seo || other.status !== 200 || other.hops.length !== 1) {
        issues.add('hreflang-target');
        continue;
      }
      if (link.language === DEFAULT_LANGUAGE) continue;
      if (other.seo.language !== link.language) issues.add('hreflang-language');
      if (link.language === seo.language && link.url !== page.url)
        issues.add('hreflang-self');
      if (
        !other.seo.alternates.some(
          (back) => back.url === page.url && back.language === seo.language,
        )
      )
        issues.add('hreflang-return');
    }
    page.issues = [...issues];
  }
}
