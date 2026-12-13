/** Run from an installed consumer with devkit run --label site-check --kind test -- bun site-verification.ts */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand, withRunScratch } from 'stitchdevkit';
import { DevkitCliOutputSchemas } from 'stitchdevkit/cli';

const installed = path.resolve('node_modules/.bin/devkit');
const origin = 'https://catalog.test';
const address = `${origin}/guide`;
let revision = 'clean';
let pageRequests = 0;
using server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    if (request.method !== 'GET' || request.headers.get('host') !== 'catalog.test')
      return new Response(null, { status: 400 });
    switch (new URL(request.url).pathname) {
      case '/robots.txt':
        return new Response('User-agent: *\nAllow: /');
      case '/sitemap.xml':
        return new Response(
          `<sitemapindex><sitemap><loc>${origin}/part.xml</loc></sitemap></sitemapindex>`,
        );
      case '/part.xml':
        return new Response(`<urlset><url><loc>${address}</loc></url></urlset>`);
      case '/guide':
        pageRequests++;
        return new Response(`<link rel="canonical" href="${address}">`, {
          headers: {
            'Content-Type': 'text/html',
            'X-Robots-Tag': revision === 'clean' ? 'index' : 'noindex',
          },
        });
      default:
        return new Response(null, { status: 404 });
    }
  },
});

await withRunScratch({ prefix: 'site-example' }, async ({ root }) => {
  const site = async (args: string[], expected: number) => {
    const run = await runFiniteCommand({
      argv: [process.execPath, '--no-env-file', installed, 'site', ...args],
      cwd: root,
      environment: { declared: {} },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 64 * 1024 } },
      timeoutMs: 30_000,
    });
    if (run.exitCode !== expected)
      throw new Error(
        `Unexpected site command result: ${commandText(run, 'stderr', { trim: true })}`,
      );
    return commandText(run, 'stdout', { trim: true });
  };
  for (const build of ['clean', 'broken']) {
    revision = build;
    const profile = {
      schema: 'site-profile/v1',
      build,
      origins: [{ origin, target: server.url.origin }],
      sitemap: `${origin}/sitemap.xml`,
      robots: { agent: 'PageBot', crawl: 'allow', index: 'allow' },
      expectedUrls: [address],
      publicPaths: [address],
      limits: {
        concurrency: 2,
        maxTargets: 20,
        requestsPerSecond: 50,
        timeoutMs: 15_000,
      },
    };
    const file = `${build}.profile.json`;
    await writeFile(path.join(root, file), JSON.stringify(profile), {
      mode: 0o600,
      flag: 'wx',
    });
    const output = await site(
      [
        'verify',
        '--config',
        file,
        '--report',
        `${build}.json`,
        '--checkpoint',
        `${build}.jsonl`,
        '--full',
      ],
      build === 'clean' ? 0 : 1,
    );
    if (
      !output.includes(
        build === 'clean' ? 'passed pages=1' : `${address} HTTP 200 header-noindex`,
      )
    )
      throw new Error('Verification did not identify the expected page and verdict');
    console.log(build, output);
  }
  const comparison = DevkitCliOutputSchemas.site.parse(
    JSON.parse(await site(['compare', 'clean.json', 'broken.json', '--json'], 0)),
  );
  if (
    pageRequests !== 2 ||
    comparison.schema !== 'site-comparison/v1' ||
    comparison.changed.length !== 1 ||
    !comparison.changed[0]?.fields.includes('seo') ||
    comparison.changed[0].before.seo?.headerNoindex !== false ||
    comparison.changed[0].after.seo?.headerNoindex !== true
  )
    throw new Error('Missing change in the server response');
  console.log('Verified both builds and their noindex difference');
});
