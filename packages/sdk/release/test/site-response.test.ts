import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { until } from '../../../../test/fixtures/until.ts';
import { type SiteObservation, SiteProfileSchema } from '../src/site/contract.ts';
import { SiteReader } from '../src/site/http.ts';
import { SiteScope } from '../src/site/scope.ts';
import {
  canonicalLink,
  markup,
  ORIGIN,
  SITE_CANARY,
  siteFixture,
  siteId,
  siteMap,
} from './fixtures/site-verification.ts';

test('each Location is confined before GET, including on 200, with no cookies, credentials or reflected data', async () => {
  using trap = await siteFixture(() => new Response('unreachable'));
  const withCredentials = new URL('/nobody', ORIGIN);
  withCredentials.username = SITE_CANARY;
  const protectedQueries = `/private/${SITE_CANARY}?key=${SITE_CANARY}`;
  const seen: string[] = [];
  const paths = [
    '/go',
    '/cycle',
    '/missing',
    '/external',
    '/unexpected',
    '/ambiguous',
    '/leak',
    protectedQueries,
  ];
  using stand = await siteFixture((url, req) => {
    for (const header of ['authorization', 'cookie', 'proxy-authorization', 'referer'])
      if (req.headers.has(header)) seen.push(header);
    if (url.pathname === '/sitemap.xml')
      return new Response(siteMap(paths.map((route) => ORIGIN + route)));
    const hop = (location: string, status = 302) =>
      new Response('', {
        status,
        headers: {
          location,
          'set-cookie': `key=${SITE_CANARY}`,
          authorization: `Bearer ${SITE_CANARY}`,
        },
      });
    if (url.pathname === '/go') return hop('/middle', 301);
    if (url.pathname === '/middle')
      return hop(`https://second.test/final?secret=${SITE_CANARY}`, 307);
    if (url.pathname === '/final') return markup(canonicalLink(`${ORIGIN}/go`));
    if (url.pathname === '/cycle') return hop('/cycle');
    if (url.pathname === '/missing') return new Response('', { status: 302 });
    if (url.pathname === '/external') return hop('/step');
    if (url.pathname === '/step') return hop(`${trap.target}/${SITE_CANARY}`);
    if (url.pathname === '/unexpected') return hop('/nobody', 200);
    if (url.pathname === '/ambiguous') return hop(`/nobody, ${trap.target}`);
    if (url.pathname === '/leak') return hop(withCredentials.href);
    if (url.pathname.startsWith('/private/'))
      return markup(`${canonicalLink(url.href)}<!--${SITE_CANARY}-->`, 200, {
        'x-robots-tag': SITE_CANARY,
      });
  });
  const settings = {
    origins: [
      ...stand.profile.origins,
      { origin: 'https://second.test', target: stand.target },
    ],
  };
  const command = await stand.verify(settings, ['--checkpoint', 'resume.jsonl']);
  expect(command.code, command.err).toBe(1);
  const report = await command.result();
  const page = (route: string) => report.pages.find((row) => row.url === siteId(route));
  expect(page('/go')?.status).toBe(200);
  expect(page('/go')?.hops.map((item) => item.status)).toEqual([301, 307, 200]);
  expect(page('/go')?.issues).toEqual(['redirect']);
  expect(page('/external')?.issues).toEqual(['redirect', 'origin-denied']);
  expect(page('/cycle')?.issues).toContain('redirect-cycle');
  expect(page('/missing')?.issues).toContain('location-missing');
  expect(page('/unexpected')?.issues).toContain('location-unexpected');
  expect(page('/ambiguous')?.issues).toContain('location-ambiguous');
  expect(page('/leak')?.issues).toContain('url-invalid');
  expect(page(protectedQueries)?.issues).toEqual([]);
  expect(stand.hits.some((url) => url.pathname === '/nobody')).toBe(false);
  const retry = await stand.verify(settings, [
    '--checkpoint',
    'resume.jsonl',
    '--resume',
    '--json',
  ]);
  expect(retry.code).toBe(1);
  expect((await retry.result()).pages.map((p) => p.issues)).toEqual(
    report.pages.map((p) => p.issues),
  );
  const evidence =
    command.err +
    command.out +
    JSON.stringify(report) +
    retry.out +
    retry.err +
    (await readFile(path.join(stand.cwd, 'resume.jsonl'), 'utf8'));
  expect(evidence).not.toContain(SITE_CANARY);
  expect(evidence).not.toContain('<link');
  expect(evidence).not.toContain('Bearer');
  expect(trap.hits).toHaveLength(0);
  expect(seen).toEqual([]);
  const limited = await stand.verify({
    ...settings,
    limits: { requestsPerSecond: 1000, maxRedirects: 1 },
  });
  expect(limited.out).toContain('redirect-limit');
});

test('server HTML alone proves one self canonical and reciprocal language targets', async () => {
  const alternate = (lang: string, href: string) =>
    `<link href="${href}" rel="alternate" hreflang="${lang}">`;
  const links = alternate('en', `${ORIGIN}/en`) + alternate('fr', `${ORIGIN}/fr`);
  let en = canonicalLink(`${ORIGIN}/en`) + links;
  let fr = canonicalLink(`${ORIGIN}/fr`) + links;
  using stand = await siteFixture((url) => {
    if (url.pathname === '/sitemap.xml')
      return new Response(siteMap([`${ORIGIN}/en`, `${ORIGIN}/fr`]));
    if (url.pathname === '/en')
      return markup(`<html lang="en"><head>${en}</head></html>`);
    if (url.pathname === '/fr')
      return markup(`<html lang="FR"><head>${fr}</head></html>`);
  });
  const settings = { languages: ['en', 'fr'] };
  const first = await stand.verify(settings);
  expect(first.code, first.err + first.out).toBe(0);
  fr = canonicalLink(`${ORIGIN}/fr`).repeat(2) + alternate('fr', `${ORIGIN}/fr`);
  const absent = await stand.verify(settings);
  expect(absent.out).toContain('hreflang-missing');
  expect(absent.out).toContain('hreflang-return');
  expect(absent.out).toContain('canonical-duplicate');
  fr =
    canonicalLink(`https://unrelated.test/${SITE_CANARY}`) +
    alternate('fr', `${ORIGIN}/en`) +
    alternate('en', `${ORIGIN}/missing`);
  en =
    '<script>document.write("' +
    canonicalLink(`${ORIGIN}/en`) +
    '")</script><template>' +
    canonicalLink(`${ORIGIN}/en`) +
    '</template>' +
    links;
  const wrong = await stand.verify(settings);
  expect(wrong.code).toBe(1);
  for (const message of [
    'canonical-missing',
    'canonical-invalid',
    'origin-denied',
    'hreflang-language',
    'hreflang-target',
  ])
    expect(wrong.out).toContain(message);
  expect(wrong.out).not.toContain(SITE_CANARY);
  en = canonicalLink(`${ORIGIN}/fr`) + links;
  expect((await stand.verify(settings)).out).toContain('canonical-mismatch');
  expect(stand.hits.some((url) => url.pathname === '/missing')).toBe(false);
});

test('crawl policy, scoped X-Robots-Tag and agent meta noindex are independent expectations', async () => {
  let rules =
    'User-agent: *\nDisallow: /\nUser-agent: PageBot\nDisallow: /p*\nUser-agent: pagebot\nAllow: /page$ # active\n';
  let header = 'other: noindex';
  let meta = '<meta name="other" content="none">';
  using stand = await siteFixture((url) => {
    if (url.pathname === '/robots.txt') return new Response(rules);
    if (url.pathname === '/page')
      return markup(canonicalLink(url.href) + meta, 200, { 'X-Robots-Tag': header });
  });
  expect((await stand.verify()).code).toBe(0);
  rules = 'User-agent: *\nDisallow: /*age$';
  expect((await stand.verify()).out).toContain('robots-disallowed');
  header = 'other: index, PageBot: nofollow, noindex';
  meta = '<META NAME="pageBot" CONTENT="no&#105;ndex, follow">';
  const denied = await stand.verify();
  expect(denied.out).toContain('header-noindex');
  expect(denied.out).toContain('meta-noindex');
  const closed = { robots: { agent: 'PageBot', crawl: 'deny', index: 'deny' } };
  expect((await stand.verify(closed)).code).toBe(0);
  rules = 'User-agent: *\nAllow: /';
  meta = '';
  header = 'index,follow';
  const open = await stand.verify(closed);
  expect(open.out).toContain('robots-allowed');
  expect(open.out).toContain('noindex-missing');
  meta = '<meta NAME="Robots" content="none">';
  const hidden = await stand.verify();
  expect(hidden.out).toContain('meta-noindex');
  expect(hidden.out).not.toContain('header-noindex');
  rules = '<html>fallback';
  expect((await stand.verify()).err).toContain('robots-invalid');
});

test('measure encoded body bytes and decoded HTML bytes separately and reject unknown or excessive values', async () => {
  const html = `${canonicalLink(`${ORIGIN}/page`)}<div>${'x'.repeat(10_000)}</div>`;
  let bytes = gzipSync(html);
  let encoding = 'gzip';
  using stand = await siteFixture((url) => {
    if (url.pathname === '/page')
      return new Response(bytes, {
        headers: {
          'content-type': 'text/html',
          'content-encoding': encoding,
        },
      });
  });
  for (const [type, raw] of new Map([
    ['gzip', gzipSync(html)],
    ['br', brotliCompressSync(html)],
    ['deflate', deflateSync(html)],
  ])) {
    encoding = type;
    bytes = raw;
    const run = await stand.verify();
    expect(run.code, run.err + run.out).toBe(0);
    const [page] = (await run.result()).pages;
    expect(page?.metrics.htmlBytes).toBe(Buffer.byteLength(html));
    expect(page?.metrics.wireBytes).toBe(raw.length);
    expect(page?.metrics.ttfbMs).toBeGreaterThan(0);
    expect(page?.metrics.ttfbMs).toBe(page?.hops[0]?.ttfbMs);
  }
  const limits = { maxBytes: 512, requestsPerSecond: 1000 };
  expect((await stand.verify({ limits })).out).toContain('response-too-large');
  const thresholds = { ttfbMs: 0, htmlBytes: 1, wireBytes: 1 };
  const slow = await stand.verify({ thresholds });
  expect(slow.code).toBe(1);
  for (const field of Object.keys(thresholds))
    expect(slow.out).toContain(`${field}-limit`);
  encoding = 'custom';
  const unknown = await stand.verify({ thresholds });
  expect(unknown.out).toContain('encoding-unsupported');
  expect(unknown.out).toContain('htmlBytes-unknown');
  expect(unknown.out).toContain('wireBytes-limit');
  const [unpacked] = (await unknown.result()).pages;
  expect(unpacked?.metrics.htmlBytes).toBeNull();
  expect(unpacked?.metrics.wireBytes).toBe(bytes.length);
  encoding = 'gzip';
  bytes = Buffer.from('broken');
  expect((await stand.verify()).out).toContain('decompression-failed');
});

test('TTFB is available before the last byte arrives', async () => {
  const release = Promise.withResolvers<void>();
  const first = new TextEncoder().encode('a'.repeat(65_536));
  using stand = await siteFixture(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(first);
            await release.promise;
            controller.enqueue(new Uint8Array([33]));
            controller.close();
          },
        }),
      ),
  );
  const scope = new SiteScope(SiteProfileSchema.parse(stand.profile));
  const reader = new SiteReader(scope, new AbortController().signal);
  const hops: SiteObservation[] = [];
  const reading = reader.get(scope.root, hops);
  try {
    await until(() => hops.length === 1, 5_000);
    expect(hops[0]?.ttfbMs).toBeGreaterThan(0);
    expect(hops[0]?.wireBytes).toBeNull();
  } finally {
    release.resolve();
    const full = await reading;
    expect(hops[0]?.ttfbMs).toBe(full.ttfbMs);
    expect(full.wireBytes).toBe(first.length + 1);
  }
});
