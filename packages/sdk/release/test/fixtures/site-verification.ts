import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { runDevkitCli } from '../../src/devkit-cli.ts';
import { SiteReportSchema } from '../../src/site/contract.ts';

const temporary = temporaryRoots();
export const ORIGIN = 'https://catalog.test';
export const SITE_CANARY = 'URL_MARKER_99712';
export const siteId = (route: string) => sha256Hex(ORIGIN + route);
export const canonicalLink = (href: string) =>
  `<link rel="canonical" href="${href.replaceAll('&', '&amp;')}">`;
export const markup = (
  text: string,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(text, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });

export function siteMap(entries: string[], index = false) {
  const parent = index ? 'sitemapindex' : 'urlset';
  const child = index ? 'sitemap' : 'url';
  return (
    '<?xml version="1.0"?><' +
    parent +
    ' xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    entries
      .map((value) => `<${child}><loc>${value.replaceAll('&', '&amp;')}</loc></${child}>`)
      .join('') +
    '</' +
    parent +
    '>'
  );
}

export async function siteCommand(cwd: string, args: string[], signal?: AbortSignal) {
  let out = '';
  let err = '';
  const code = await runDevkitCli({
    args,
    cwd,
    signal,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

export async function siteFixture(
  respond: (
    url: URL,
    request: Request,
  ) => Response | undefined | Promise<Response | undefined>,
  unix = false,
) {
  const cwd = unix ? await temporary.shortRoot('site-') : await temporary('site-');
  const hits: URL[] = [];
  const socket = path.join(cwd, 'candidate.sock');
  const server = Bun.serve({
    ...(unix ? { unix: socket } : { hostname: '127.0.0.1', port: 0 }),
    async fetch(request) {
      const parsed = new URL(request.url);
      const url = new URL(
        `https://${request.headers.get('host')}${parsed.pathname}${parsed.search}`,
      );
      hits.push(url);
      const result = await respond(url, request);
      if (result) return result;
      if (url.pathname === '/sitemap.xml')
        return new Response(siteMap([`${ORIGIN}/page`]));
      if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /');
      return markup(canonicalLink(url.href));
    },
  });
  const profile = {
    schema: 'site-profile/v1',
    build: 'A',
    sitemap: `${ORIGIN}/sitemap.xml`,
    origins: [
      unix
        ? { origin: ORIGIN, unix: socket }
        : { origin: ORIGIN, target: server.url.origin },
    ],
    limits: { requestsPerSecond: 1000 },
    robots: { agent: 'PageBot', crawl: 'allow', index: 'allow' },
  };
  let invocation = 0;
  const verify = async (
    overrides: Record<string, unknown> = {},
    options: string[] = [],
    signal?: AbortSignal,
  ) => {
    invocation++;
    const report = path.join(cwd, `report-${invocation}.json`);
    const config = path.join(cwd, `profile-${invocation}.json`);
    await writeFile(config, JSON.stringify({ ...profile, ...overrides }));
    const args = [
      'site',
      'verify',
      '--config',
      config,
      '--report',
      report,
      '--full',
      ...options,
    ];
    const command = await siteCommand(cwd, args, signal);
    return {
      ...command,
      report,
      args,
      async result() {
        return SiteReportSchema.parse(JSON.parse(await readFile(report, 'utf8')));
      },
    };
  };
  return {
    cwd,
    hits,
    verify,
    profile,
    target: server.url.origin,
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}
