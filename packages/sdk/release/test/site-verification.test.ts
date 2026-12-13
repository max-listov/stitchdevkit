import { expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DevkitCliOutputSchemas } from '../src/cli/schemas.ts';
import {
  canonicalLink,
  markup,
  ORIGIN,
  SITE_CANARY,
  siteCommand,
  siteFixture,
  siteId,
  siteMap,
} from './fixtures/site-verification.ts';

test('site verify is explicit, leaves verify <consumer-root> intact and walks all nested XML by GET', async () => {
  const requests: string[] = [];
  using stand = await siteFixture((url, request) => {
    requests.push(
      `${request.method} ${request.headers.get('user-agent')} ${url.hostname}`,
    );
    if (url.pathname === '/sitemap.xml')
      return new Response(siteMap([`${ORIGIN}/region`], true));
    if (url.pathname === '/region')
      return new Response(siteMap([`${ORIGIN}/current`], true));
    if (url.pathname === '/current')
      return new Response(
        siteMap([
          `${ORIGIN}/guide`,
          `${ORIGIN}/guide?a=1&b=2`,
          'https://other.test/guide',
        ]),
      );
  });
  const help = await siteCommand(stand.cwd, ['site', '--help']);
  expect(help.code).toBe(0);
  expect(help.out).toContain('site verify');
  expect((await siteCommand(stand.cwd, ['verify', 'site', '--help'])).out).toContain(
    'consumer-root',
  );
  const args = ['site', 'verify', '--config', 'input.json', '--report', 'out.json'];
  expect((await siteCommand(stand.cwd, args)).code).toBe(2);
  expect((await siteCommand(stand.cwd, [...args, '--full', '--resume'])).code).toBe(2);
  expect(
    (await siteCommand(stand.cwd, [...args, '--full', '--extra', SITE_CANARY])).err,
  ).not.toContain(SITE_CANARY);
  expect(stand.hits).toHaveLength(0);
  const result = await stand.verify(
    {
      origins: [
        ...stand.profile.origins,
        { origin: 'https://other.test', target: stand.target },
      ],
    },
    ['--json'],
  );
  expect(result.code, result.err + result.out).toBe(0);
  const report = await result.result();
  expect(DevkitCliOutputSchemas.site.parse(JSON.parse(result.out))).toEqual(report);
  expect(report.ok).toBe(true);
  expect(report.pages).toHaveLength(3);
  expect((await stat(result.report)).mode & 0o777).toBe(0o600);
  expect(requests).toHaveLength(13);
  expect(requests.every((value) => value.startsWith('GET PageBot '))).toBe(true);
  expect(
    stand.hits
      .filter((url) => url.pathname === '/guide')
      .map((url) => url.href)
      .sort(),
  ).toEqual([`${ORIGIN}/guide`, `${ORIGIN}/guide?a=1&b=2`, 'https://other.test/guide']);
});

test('the same build can be served entirely over a private Unix socket', async () => {
  using stand = await siteFixture(() => undefined, true);
  const command = await stand.verify();
  expect(command.code, command.err + command.out).toBe(0);
  expect(stand.hits.map((url) => url.pathname)).toEqual([
    '/sitemap.xml',
    '/robots.txt',
    '/page',
    '/sitemap.xml',
    '/robots.txt',
  ]);
});

test('XML structure, cycles, duplicates, limits and origins fail before any forbidden request', async () => {
  let xml = '';
  let outside = 0;
  using other = await siteFixture(() => {
    outside++;
    return new Response('denied');
  });
  using stand = await siteFixture((url) => {
    if (url.pathname === '/sitemap.xml') return new Response(xml);
    if (url.pathname === '/child')
      return new Response(siteMap([`${ORIGIN}/sitemap.xml`], true));
    throw new Error('unexpected target');
  });
  const withCredentials = new URL(ORIGIN);
  withCredentials.username = SITE_CANARY;
  const cases: Array<[string, string]> = [
    ['', 'sitemap-empty'],
    [siteMap([]), 'sitemap-empty'],
    ['<urlset><url></urlset>', 'sitemap-invalid-xml'],
    ['<!DOCTYPE urlset><urlset/>', 'sitemap-doctype'],
    ['<error/>', 'sitemap-invalid-root'],
    ['<urlset>failed<url/></urlset>', 'sitemap-invalid-text'],
    ['<urlset><url/></urlset>', 'sitemap-loc-count'],
    ['<urlset><sitemap/></urlset>', 'sitemap-invalid-entry'],
    ['<urlset><url><loc><p/></loc></url></urlset>', 'sitemap-invalid-loc'],
    ['<urlset xmlns="wrong"/>', 'sitemap-namespace'],
    [siteMap([`${ORIGIN}/x`, `${ORIGIN}/x`]), 'sitemap-duplicate'],
    [siteMap([`${ORIGIN}/child`], true), 'sitemap-cycle'],
    [siteMap([`${other.target}/${SITE_CANARY}`], true), 'origin-denied'],
    [siteMap([`${other.target}/${SITE_CANARY}`]), 'origin-denied'],
    [siteMap([withCredentials.href]), 'url-invalid'],
    [siteMap([`/${SITE_CANARY}`]), 'url-invalid'],
  ];
  for (const [source, code] of cases) {
    xml = source;
    const run = await stand.verify();
    expect(run.code, code).toBe(1);
    expect(run.err).toContain(code);
    expect(run.err + run.out).not.toContain(SITE_CANARY);
  }
  xml = siteMap([`${ORIGIN}/child`], true);
  expect((await stand.verify({ limits: { maxDepth: 0 } })).err).toContain('depth-limit');
  expect((await stand.verify({ limits: { maxTargets: 1 } })).err).toContain(
    'target-limit',
  );
  expect(
    (await stand.verify({ origins: [{ origin: ORIGIN, target: 'https://denied.test' }] }))
      .err,
  ).toContain('target-not-loopback');
  expect((await stand.verify({ headers: { cookie: SITE_CANARY } })).err).toBe(
    'devkit site: profile-invalid\n',
  );
  expect((await stand.verify({ expectedUrls: [ORIGIN, ORIGIN] })).err).toContain(
    'expected-duplicate',
  );
  expect(
    (await stand.verify({ publicPaths: [`${ORIGIN}?q=${SITE_CANARY}`] })).err,
  ).toContain('public-path-invalid');
  expect(
    stand.hits.every((url) => ['/sitemap.xml', '/child'].includes(url.pathname)),
  ).toBe(true);
  expect(outside).toBe(0);
});

test('an equal-sized substitution fails and comparable builds identify URL, status, SEO and measurements', async () => {
  let broken = false;
  using stand = await siteFixture((url) => {
    if (url.pathname === '/sitemap.xml')
      return new Response(
        siteMap([`${ORIGIN}/kept`, ORIGIN + (broken ? '/added' : '/removed')]),
      );
    if (broken && url.pathname === '/kept')
      return markup(
        `${canonicalLink(url.href)}<meta name="robots" content="noindex">`,
        503,
      );
  });
  const data = {
    expectedUrls: [`${ORIGIN}/kept`, `${ORIGIN}/removed`],
    publicPaths: [`${ORIGIN}/kept`],
  };
  const before = await stand.verify(data);
  expect(before.code, before.err).toBe(0);
  const mismatch = await stand.verify({
    expectedUrls: [`${ORIGIN}/kept`, `${ORIGIN}/added`],
  });
  const shortfall = await mismatch.result();
  expect(mismatch.code).toBe(1);
  expect(mismatch.out).toContain('failed pages=2 missing=1 unexpected=1');
  expect(shortfall.pages.map((page) => page.issues)).toEqual([[], []]);
  expect(shortfall.missing).toEqual([siteId('/added')]);
  expect(shortfall.unexpected).toEqual([siteId('/removed')]);
  broken = true;
  const after = await stand.verify({ ...data, build: 'B' });
  expect(after.code).toBe(1);
  expect(after.out).toContain(`${ORIGIN}/kept HTTP 503 status-not-200, meta-noindex`);
  const report = await after.result();
  expect(report.missing).toEqual([siteId('/removed')]);
  expect(report.unexpected).toEqual([siteId('/added')]);
  const compare = (current: string, ...args: string[]) =>
    siteCommand(stand.cwd, ['site', 'compare', before.report, current, ...args]);
  const result = await compare(after.report, '--json');
  expect(result.code, result.err).toBe(0);
  const diff = DevkitCliOutputSchemas.site.parse(JSON.parse(result.out));
  if (diff.schema !== 'site-comparison/v1') throw new Error('comparison missing');
  expect(diff.added).toEqual(report.unexpected);
  expect(diff.removed).toEqual(report.missing);
  expect(diff.changed).toHaveLength(1);
  expect(diff.changed[0]?.fields).toEqual(['status', 'seo', 'metrics', 'issues']);
  expect(diff.changed[0]?.before.status).toBe(200);
  expect(diff.changed[0]?.after.status).toBe(503);
  expect((await compare(after.report)).out).toContain('added=1 removed=1 changed=1');
  const refused = await stand.verify({
    robots: { ...stand.profile.robots, agent: 'Different' },
  });
  expect((await compare(refused.report)).err).toContain('profiles-incompatible');
  const forged = path.join(stand.cwd, 'forged.json');
  await writeFile(forged, JSON.stringify({ ...report, pages: report.pages.slice(1) }));
  expect((await compare(forged)).err).toContain('coverage-incomplete');
  expect((await compare(before.args[3] ?? '')).err).toContain('report-invalid');
  expect(await readFile(before.report, 'utf8')).not.toContain('<link');
});
