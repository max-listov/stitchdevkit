import { expect, test } from 'bun:test';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  answeredAddresses,
  canonicalAddresses,
  judgeSiteAddresses,
  pageAddresses,
  type ServedSitePages,
  type SiteAddressRules,
  servedSitePages,
} from '../src/static-site/site-addresses.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const SITE = String.fromCodePoint(0x0441, 0x0430, 0x0439, 0x0442);

const tempRoot = temporaryRoots();
const clean: SiteAddressRules = {
  cleanUrls: true,
  immutablePrefixes: ['/_assets/'],
  notFoundPage: '404.html',
};

test('a page answers where the fragment of the node answers it, its canonical address first', () => {
  expect(pageAddresses('index.html', clean)).toEqual(['/']);
  expect(pageAddresses('about.html', clean)).toEqual(['/about']);
  expect(pageAddresses('docs/index.html', clean)).toEqual(['/docs/', '/docs']);
  /* Not pages: the page for a missing address, an asset named by its content, anything not HTML. */
  expect(pageAddresses('404.html', clean)).toEqual([]);
  expect(pageAddresses('_assets/app.3f9a.html', clean)).toEqual([]);
  expect(pageAddresses('media/film.mp4', clean)).toEqual([]);
  const plain = { cleanUrls: false, immutablePrefixes: [] };
  expect(pageAddresses('about.html', plain)).toEqual(['/about.html']);
  expect(pageAddresses('docs/index.html', plain)).toEqual([
    '/docs/',
    '/docs',
    '/docs/index.html',
  ]);
});

test('a candidate that keeps every page passes; one that loses a page is refused by its address', () => {
  const live = ['index.html', 'about/index.html', 'blog/post.html', '404.html'];
  const served: ServedSitePages = {
    state: 'served',
    from: '/srv/site/current/dist',
    addresses: canonicalAddresses(live, clean),
  };
  expect(served.addresses).toEqual(['/', '/about/', '/blog/post']);
  /* The same pages, one moved from a directory index to a file of its own and one new. */
  const kept = judgeSiteAddresses({
    served,
    candidateFiles: [
      'index.html',
      'about/index.html',
      'blog/post/index.html',
      'new.html',
    ],
    rules: clean,
    retired: [],
  });
  expect(kept).toEqual({
    refusal: null,
    lines: [
      '→ site addresses: all 3 pages of the live site answer in the candidate (2 new)',
    ],
  });
  /* `about/index.html` became `about.html`: `/about` still answers, `/about/` does not. */
  const lost = judgeSiteAddresses({
    served,
    candidateFiles: ['index.html', 'about.html'],
    rules: clean,
    retired: [],
  });
  expect(lost.refusal).toBe(
    'site-addresses-lost: 2 address(es) the live site answers at are not in the candidate: /about/, /blog/post; restore the pages, redirect them, or declare them in retiredAddresses',
  );
  /* Declared retired, the same candidate passes, and a retirement that is stale is said. */
  expect(
    judgeSiteAddresses({
      served,
      candidateFiles: ['index.html', 'about.html'],
      rules: clean,
      retired: ['/about/', '/blog/post', '/gone-long-ago'],
    }),
  ).toEqual({
    refusal: null,
    lines: [
      '→ site addresses: all 1 pages of the live site answer in the candidate (1 new, 2 retired)',
      '⚠ retiredAddresses names /gone-long-ago, which the live site no longer answers at; the entry can go',
    ],
  });
  /* A retirement the candidate contradicts by still answering is refused. */
  expect(
    judgeSiteAddresses({
      served,
      candidateFiles: live,
      rules: clean,
      retired: ['/about/'],
    }).refusal,
  ).toStartWith('site-addresses-retired-but-served: the candidate answers at /about/');
  /* Nothing to compare with when nothing answers yet; a reading that failed refuses. */
  expect(
    judgeSiteAddresses({
      served: { state: 'none' },
      candidateFiles: live,
      rules: clean,
      retired: [],
    }).refusal,
  ).toBeNull();
  expect(
    judgeSiteAddresses({
      served: { state: 'unknown', reason: 'nginx did not print itself' },
      candidateFiles: live,
      rules: clean,
      retired: [],
    }).refusal,
  ).toStartWith('site-addresses-unknown: nginx did not print itself');
  expect(answeredAddresses(['about.html'], clean).has('/about/')).toBe(false);
});

/** A runtime root whose link names a release of the site, sealed with its serving. */
async function liveRelease(serving: Record<string, unknown>, files: string[]) {
  const runtimeRoot = await tempRoot('devkit-site-addresses-');
  const release = path.join(runtimeRoot, 'releases', 'a'.repeat(40));
  for (const file of files) {
    await mkdir(path.dirname(path.join(release, 'pages', file)), { recursive: true });
    await writeFile(path.join(release, 'pages', file), file);
  }
  await mkdir(path.join(release, '.release'), { recursive: true });
  await writeFile(
    path.join(release, '.release/runtime-manifest.json'),
    JSON.stringify(manifestWith(serving)),
  );
  await symlink(`releases/${'a'.repeat(40)}`, path.join(runtimeRoot, 'current'));
  return runtimeRoot;
}

test('the node reads the pages of the release its link names by that release own serving', async () => {
  /* The live release served without clean addresses; the candidate's rules do not apply to it. */
  const runtimeRoot = await liveRelease(
    { root: 'pages', cleanUrls: false, immutablePrefixes: [] },
    ['index.html', 'about.html', 'style.css'],
  );
  const served = await servedSitePages({
    runtimeRoot,
    domains: ['site.invalid'],
    rules: clean,
    effectiveConfig: async () => {
      throw new Error('nginx is not asked while a release is served');
    },
  });
  expect(served).toEqual({
    state: 'served',
    from: path.join(await realRoot(runtimeRoot), 'releases', 'a'.repeat(40), 'pages'),
    /* Without clean addresses a page answers at its file name; the stylesheet is no page. */
    addresses: ['/', '/about.html'],
  });
});

async function realRoot(root: string) {
  return realpath(root);
}

test('before the first release the node reads the pages of the hand-written server that answers for the names', async () => {
  const runtimeRoot = await tempRoot('devkit-site-addresses-');
  const handWritten = await tempRoot('devkit-site-hand-written-');
  await mkdir(path.join(handWritten, 'about'), { recursive: true });
  await writeFile(path.join(handWritten, 'index.html'), 'home');
  await writeFile(path.join(handWritten, 'about/index.html'), 'about');
  const nginx = `# configuration file /etc/nginx/sites-enabled/site.conf:
server {
    server_name site.invalid www.site.invalid;
    root ${handWritten};
    location / { try_files $uri $uri/index.html =404; }
}
`;
  const read = (text: string | null) =>
    servedSitePages({
      runtimeRoot,
      domains: ['site.invalid'],
      rules: clean,
      effectiveConfig: async () =>
        text === null ? { status: 'unavailable' } : { status: 'ok', text },
    });
  expect(await read(nginx)).toEqual({
    state: 'served',
    from: handWritten,
    addresses: ['/', '/about/'],
  });
  /* Nobody answers for the names: a first site. nginx that does not print itself: unknown. */
  expect(await read(nginx.replaceAll('site.invalid', 'other.invalid'))).toEqual({
    state: 'none',
  });
  expect((await read(null)).state).toBe('unknown');

  /* A root named with a space, `%` and `#` is read as itself, not as the URL its name would spell. */
  const named = path.join(await tempRoot('devkit-site-named-'), `${SITE} a%20b#1`);
  await mkdir(named, { recursive: true });
  await writeFile(path.join(named, 'index.html'), 'home');
  expect(await read(nginx.replace(`root ${handWritten};`, `root "${named}";`))).toEqual({
    state: 'served',
    from: named,
    addresses: ['/'],
  });
});

function manifestWith(serving: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    targets: [
      {
        kind: 'static',
        id: 'site',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        serving,
      },
    ],
    routes: [],
  };
}
