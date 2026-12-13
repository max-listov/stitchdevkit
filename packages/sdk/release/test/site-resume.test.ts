import { expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SiteReport } from '../src/site/contract.ts';
import {
  canonicalLink,
  markup,
  ORIGIN,
  SITE_CANARY,
  siteFixture,
  siteMap,
} from './fixtures/site-verification.ts';

const saved = ['--checkpoint', 'resume.jsonl'];
const resume = [...saved, '--resume'];

function conclusions(report: SiteReport) {
  return report.pages.map((page) => ({
    url: page.url,
    status: page.status,
    allowed: page.robotsAllowed,
    seo: page.seo,
    issues: page.issues,
  }));
}

test('abort commits only finished pages, verifies each completed observation, and resumes under the same identity', async () => {
  const completed: string[] = [];
  const routes = ['one', 'two', 'three', 'four'].map(
    (name) => `${ORIGIN}/${name}?ref=${SITE_CANARY}`,
  );
  const controller = new AbortController();
  let stop = true;
  let changed = false;
  using stand = await siteFixture((url) => {
    if (url.pathname === '/sitemap.xml')
      return new Response(siteMap([`${ORIGIN}/nested`], true));
    if (url.pathname === '/nested')
      return new Response(siteMap(routes) + (changed ? '\n' : ''));
    if (url.pathname === '/robots.txt') return;
    if (stop && completed.length === 2) {
      controller.abort(new Error(SITE_CANARY));
      return new Response(SITE_CANARY);
    }
    completed.push(url.href);
    return markup(`${canonicalLink(url.href)}<!--${SITE_CANARY}-->`);
  });
  const settings = { limits: { concurrency: 1, requestsPerSecond: 1000 } };
  const first = await stand.verify(settings, saved, controller.signal);
  expect(first.code).toBe(1);
  expect(first.err).toContain('cancelled');
  expect(await Bun.file(first.report).exists()).toBe(false);
  const file = path.join(stand.cwd, 'resume.jsonl');
  const bytes = await readFile(file, 'utf8');
  expect(bytes.trim().split('\n')).toHaveLength(3);
  expect(bytes + first.err + first.out).not.toContain(SITE_CANARY);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  stop = false;
  for (const override of [
    { build: 'B' },
    {
      origins: [
        ...stand.profile.origins,
        { origin: 'https://second.test', target: stand.target },
      ],
    },
    { expectedUrls: routes },
    { thresholds: { htmlBytes: 1024 } },
    { limits: { concurrency: 2, requestsPerSecond: 1000 } },
  ]) {
    const invalid = await stand.verify({ ...settings, ...override }, resume);
    expect(invalid.err).toContain('checkpoint-mismatch');
  }
  changed = true;
  expect((await stand.verify(settings, resume)).err).toContain('checkpoint-mismatch');
  changed = false;
  expect(completed).toHaveLength(2);
  expect(await readFile(file, 'utf8')).toBe(bytes);
  const attempt = await stand.verify(settings, resume);
  expect(attempt.code, attempt.err + attempt.out).toBe(0);
  expect(completed.slice().sort()).toEqual(routes.slice().sort());
  const reference = await stand.verify(settings);
  expect(reference.code).toBe(0);
  const result = await attempt.result();
  expect(conclusions(result)).toEqual(conclusions(await reference.result()));
  expect(
    JSON.stringify(result) + attempt.out + (await readFile(file, 'utf8')),
  ).not.toContain(SITE_CANARY);
  for (const corrupted of [
    bytes.replace('"status":200', '"status":503'),
    `${bytes + bytes.split('\n')[1]}\n`,
    `${bytes + SITE_CANARY}\n`,
    bytes.slice(0, -1),
  ]) {
    await writeFile(file, corrupted);
    const invalid = await stand.verify(settings, resume);
    expect(invalid.err).toContain('checkpoint-invalid');
    expect(invalid.err).not.toContain(SITE_CANARY);
  }
  expect(completed).toHaveLength(routes.length * 2);
});

test('a changing nested XML, robots policy or on-disk build identity invalidates the run', async () => {
  let phase = 'xml';
  let visited = false;
  let build = '';
  using stand = await siteFixture(async (url) => {
    if (url.pathname === '/sitemap.xml')
      return new Response(siteMap([`${ORIGIN}/child`], true));
    if (url.pathname === '/child')
      return new Response(
        siteMap([`${ORIGIN}/page`]) +
          (phase === 'xml' && visited ? '<!--indexed-->' : ''),
      );
    if (url.pathname === '/robots.txt' && phase === 'robots' && visited)
      return new Response('User-agent: *\nDisallow: /');
    if (url.pathname !== '/page') return;
    visited = true;
    if (phase === 'build') await writeFile(build, 'B');
  });
  build = path.join(stand.cwd, 'build-id');
  await writeFile(build, 'A\n');
  const settings = {
    buildFile: 'build-id',
    publicPaths: [`${ORIGIN}/child`, `${ORIGIN}/robots.txt`],
  };
  const moved = await stand.verify(settings);
  expect(moved.code).toBe(1);
  expect(moved.err).toContain('/child document-changed');
  expect(await Bun.file(moved.report).exists()).toBe(false);
  phase = 'robots';
  visited = false;
  expect((await stand.verify(settings)).err).toContain('/robots.txt document-changed');
  phase = 'build';
  visited = false;
  expect((await stand.verify(settings)).err).toContain('build-mismatch');
  const count = stand.hits.length;
  expect((await stand.verify(settings)).err).toContain('build-mismatch');
  expect(stand.hits).toHaveLength(count);
});

test('completed redirects still cost a target when the traversal resumes', async () => {
  using stand = await siteFixture((url) => {
    if (url.pathname === '/sitemap.xml')
      return new Response(siteMap([`${ORIGIN}/a`, `${ORIGIN}/b`]));
    if (url.pathname === '/a' || url.pathname === '/b')
      return new Response(null, {
        status: 301,
        headers: { location: `${url.pathname}-after` },
      });
  });
  const settings = { limits: { maxTargets: 5, concurrency: 1, requestsPerSecond: 1000 } };
  for (const args of [saved, resume]) {
    const result = await stand.verify(settings, args);
    expect(result.code).toBe(1);
    expect(result.err).toContain('target-limit');
    expect(await Bun.file(result.report).exists()).toBe(false);
    expect(new Set(stand.hits.map((url) => url.href)).size).toBe(5);
  }
  expect(stand.hits.filter((url) => url.pathname.endsWith('-after'))).toHaveLength(1);
});

test('throttle spans XML and pages, parallelism stays bounded and the global deadline applies to waiting', async () => {
  let active = 0;
  let peak = 0;
  const barrier = Promise.withResolvers<void>();
  using stand = await siteFixture(async (url) => {
    if (url.pathname === '/sitemap.xml')
      return new Response(
        siteMap(['a', 'b', 'c', 'd'].map((name) => `${ORIGIN}/${name}`)),
      );
    if (url.pathname === '/robots.txt') return;
    active++;
    peak = Math.max(peak, active);
    if (active === 2) barrier.resolve();
    await barrier.promise;
    active--;
  });
  const start = performance.now();
  const run = await stand.verify({ limits: { concurrency: 2, requestsPerSecond: 50 } });
  expect(run.code, run.err + run.out).toBe(0);
  expect(peak).toBe(2);
  expect(stand.hits).toHaveLength(8);
  expect(performance.now() - start).toBeGreaterThanOrEqual(140);
  expect(
    (await stand.verify({ limits: { timeoutMs: 40, requestsPerSecond: 1 } })).err,
  ).toContain('time-limit');
});

test('a stalled page cannot supply a known metric or be restored as a finished result', async () => {
  const blocked = Promise.withResolvers<void>();
  let stall = true;
  using stand = await siteFixture(async (url) => {
    if (url.pathname === '/page' && stall) await blocked.promise;
  });
  const settings = {
    limits: { requestTimeoutMs: 300, requestsPerSecond: 1000 },
    thresholds: { ttfbMs: 1000 },
  };
  try {
    const request = await stand.verify(settings, saved);
    expect(request.code, request.err).toBe(1);
    expect(request.out).toContain('request-timeout');
    expect(request.out).toContain('ttfbMs-unknown');
    expect((await request.result()).pages[0]?.status).toBeNull();
    expect(
      (await readFile(path.join(stand.cwd, 'resume.jsonl'), 'utf8')).trim().split('\n'),
    ).toHaveLength(1);
  } finally {
    blocked.resolve();
  }
  stall = false;
  expect((await stand.verify(settings, resume)).code).toBe(0);
  expect(stand.hits.filter((url) => url.pathname === '/page')).toHaveLength(2);
});
