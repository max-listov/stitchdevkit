import { sha256Hex } from '../../../src/canonical-json.ts';
import type { SiteReader } from './http.ts';
import { robotsRules } from './robots.ts';
import { SiteRefusal } from './scope.ts';

function elements(parent: Bun.XML.Node) {
  const elements: Bun.XML.Node[] = [];
  for (const child of parent.children) {
    if (typeof child === 'string') {
      if (child.trim()) throw new SiteRefusal('sitemap-invalid-text');
    } else if ('name' in child) elements.push(child);
  }
  return elements;
}

/** Preserve every loc in document order until the full URL is checked. Extension locs are not entries. */
function sitemap(text: string) {
  if (!text.trim()) throw new SiteRefusal('sitemap-empty');
  if (text.includes('<!DOCTYPE')) throw new SiteRefusal('sitemap-doctype');
  let root: Bun.XML.Node;
  try {
    root = Bun.XML.parse(text, { compact: false });
  } catch (cause) {
    throw new SiteRefusal('sitemap-invalid-xml', undefined, cause);
  }
  const prefix = root.name.slice(0, root.name.lastIndexOf(':') + 1);
  const namespace = root.attributes[prefix ? `xmlns:${prefix.slice(0, -1)}` : 'xmlns'];
  if (
    (prefix || namespace !== undefined) &&
    namespace !== 'http://www.sitemaps.org/schemas/sitemap/0.9'
  )
    throw new SiteRefusal('sitemap-namespace');
  const index = root.name === `${prefix}sitemapindex`;
  if (!index && root.name !== `${prefix}urlset`)
    throw new SiteRefusal('sitemap-invalid-root');
  const entries = elements(root);
  if (!entries.length) throw new SiteRefusal('sitemap-empty');
  const locations = entries.map((entry) => {
    if (entry.name !== prefix + (index ? 'sitemap' : 'url'))
      throw new SiteRefusal('sitemap-invalid-entry');
    const locs = elements(entry).filter((child) => child.name === `${prefix}loc`);
    const [loc] = locs;
    if (!loc || locs.length !== 1) throw new SiteRefusal('sitemap-loc-count');
    let value = '';
    for (const child of loc.children) {
      if (typeof child === 'string') value += child;
      else if ('name' in child) throw new SiteRefusal('sitemap-invalid-loc');
    }
    return value.trim();
  });
  return { index, locations };
}

export async function readSiteInventory(reader: SiteReader) {
  const { scope } = reader;
  const documents = new Map<string, string>();
  const ancestors = new Set<string>();
  const pages = new Map<string, string>();
  const robots = new Map<string, ReturnType<typeof robotsRules>>();
  const read = async (url: URL) => {
    const { text, digest } = await reader.document(url);
    documents.set(url.href, digest);
    return text;
  };

  const visit = async (url: URL, depth: number): Promise<void> => {
    const address = scope.label(sha256Hex(url.href));
    if (ancestors.has(url.href)) throw new SiteRefusal('sitemap-cycle', address);
    if (documents.has(url.href) || pages.has(sha256Hex(url.href)))
      throw new SiteRefusal('sitemap-duplicate', address);
    if (depth > scope.profile.limits.maxDepth)
      throw new SiteRefusal('depth-limit', address);
    ancestors.add(url.href);
    const text = await read(url);
    try {
      const { index, locations } = sitemap(text);
      for (const value of locations) {
        reader.check();
        const target = scope.url(value);
        const key = sha256Hex(target.href);
        scope.countTarget(key);
        if (index) {
          await visit(target, depth + 1);
        } else {
          if (pages.has(key) || documents.has(target.href))
            throw new SiteRefusal('sitemap-duplicate', scope.label(key));
          pages.set(key, target.href);
        }
      }
    } catch (cause) {
      if (cause instanceof SiteRefusal && !cause.address)
        throw new SiteRefusal(cause.code, address, cause);
      throw cause;
    }
    ancestors.delete(url.href);
  };
  await visit(scope.root, 0);
  if (!pages.size) throw new SiteRefusal('sitemap-empty');
  for (const href of pages.values()) {
    const { origin } = new URL(href);
    if (robots.has(origin)) continue;
    const url = new URL('/robots.txt', origin);
    if (documents.has(url.href) || pages.has(sha256Hex(url.href)))
      throw new SiteRefusal('robots-url-conflict');
    robots.set(origin, robotsRules(await read(url), scope.profile.robots.agent));
  }
  return {
    pages,
    robots,
    signature: sha256Hex(JSON.stringify([...documents])),
    async verifyStable() {
      for (const [href, digest] of documents) {
        const after = await reader.document(new URL(href));
        if (after.digest !== digest)
          throw new SiteRefusal('document-changed', scope.label(sha256Hex(href)));
      }
    },
  };
}
