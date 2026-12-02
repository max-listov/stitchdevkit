import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readRoutePages, routePagesOf } from '../src/requirements-trace-route-pages.ts';
import { inspectRoutes, parseRoutes } from '../src/requirements-trace-specs.ts';

const tempRoot = temporaryRoots();

async function appTree(files: readonly string[]): Promise<string> {
  const root = await tempRoot('requirements-trace-route-groups-');
  for (const file of files) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), 'export default function Page() {}\n');
  }
  return root;
}

const table = [
  '| `/[locale]` | 1 | `api` | file |',
  '| `/[locale]/about` | 2 | `api` | file |',
].join('\n');
const inspect = (pages: ReadonlySet<string>) =>
  inspectRoutes({
    rows: parseRoutes(table, ['api']),
    pages,
    built: ['api'],
    planned: [],
    label: 'docs/spec/routes.md',
    rootSegment: '[locale]',
  });

/*
 * A Next route group, `(site)`, is a directory that does not enter the address: moving pages
 * into one changes no URL, and the route table must not call them missing.
 */
describe('requirements-trace pages in Next route groups', () => {
  test('a page inside a route group answers the address it serves', async () => {
    const root = await appTree([
      '(site)/page.tsx',
      '(site)/about/page.tsx',
      '(site)/layout.tsx',
    ]);
    const { pages, conflicts } = await readRoutePages(root);
    expect([...pages].sort()).toEqual(['about/page.tsx', 'page.tsx']);
    expect(conflicts).toEqual([]);
    expect(inspect(pages)).toEqual([]);
  });

  test('a page that is not there is still missing, group or not', async () => {
    const { pages } = await readRoutePages(await appTree(['(site)/page.tsx']));
    expect(inspect(pages).join('\n')).toContain('about/page.tsx is missing');
  });

  test('two groups serving one address are a conflict, named with both files', async () => {
    const { conflicts } = await readRoutePages(
      await appTree(['(site)/about/page.tsx', '(marketing)/about/page.tsx']),
    );
    expect(conflicts).toEqual([
      'about/page.tsx is served by 2 pages in different route groups: (marketing)/about/page.tsx, (site)/about/page.tsx',
    ]);
  });

  test('interception segments and parallel slots are not route groups', () => {
    const { pages, conflicts } = routePagesOf([
      'feed/(.)photo/[id]/page.tsx',
      'feed/(..)(..)photo/page.tsx',
      '@modal/login/page.tsx',
      '(shop)/cart/page.tsx',
    ]);
    expect([...pages].sort()).toEqual([
      '@modal/login/page.tsx',
      'cart/page.tsx',
      'feed/(.)photo/[id]/page.tsx',
      'feed/(..)(..)photo/page.tsx',
    ]);
    expect(conflicts).toEqual([]);
  });
});
