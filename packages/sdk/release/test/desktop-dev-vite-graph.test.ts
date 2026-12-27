import { describe, expect, test } from 'bun:test';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  detectStaleModuleExports,
  extractRuntimeExports,
  extractStaticImports,
} from '../src/desktop-dev/vite-exports.ts';
import {
  classifyAnswer,
  diskScriptFileForUrl,
  fileOf,
  httpPageWalkPorts,
  type ModuleImportCache,
  type PageWalkPorts,
  STALE_MODULE_SETTLE_MS,
  walkPage,
} from '../src/desktop-dev/vite-graph.ts';

const tempRoot = temporaryRoots();
const BASE = 'http://127.0.0.1:5173/';
const ROOT = '/Users/example-user/repo/app';

describe('oxc-parser runtime export & static import extraction', () => {
  test('extracts value exports, destructured bindings, aliases, defaults, star re-exports and excludes TS type-only exports', () => {
    const source = `
      export const alpha = 1;
      export const { beta, gamma: delta, epsilon = 2, ...restObj } = sourceObj;
      export const [first, , second = 3, ...restArr] = sourceArr;
      export function greet() {}
      export class Widget {}
      export enum Mode { Fast }
      export const enum InlinedOnly { A }
      export declare const ambientOnly: number;
      export declare function ambientFn(): void;
      export type OnlyType = string;
      export interface OnlyInterface { id: string }
      const localA = 1;
      type LocalType = number;
      interface LocalInterface { id: string }
      type LocalAlias = string;
      interface MergedName { x: number }
      const MergedName = { x: 1 };
      export { localA as renamedA, type LocalType, LocalInterface, LocalAlias, MergedName };
      export type { localA };
      export * from './reexport-one';
      export * from './reexport-two';
      export type * from './type-star';
      export * as namespaceExport from './ns';
      export type * as typeNamespace from './type-ns';
      export default function main() {}
    `;
    const summary = extractRuntimeExports('example.ts', source);
    expect(summary).not.toBeNull();
    expect([...(summary?.names ?? [])].sort()).toEqual([
      'MergedName',
      'Mode',
      'Widget',
      'alpha',
      'beta',
      'default',
      'delta',
      'epsilon',
      'first',
      'greet',
      'namespaceExport',
      'renamedA',
      'restArr',
      'restObj',
      'second',
    ]);
    expect(summary?.starReExports).toBe(2);

    // export default interface emits no runtime binding.
    const defaultInterface = extractRuntimeExports(
      'iface.ts',
      'export default interface OnlyIface { a: number }',
    );
    expect([...(defaultInterface?.names ?? [])]).toEqual([]);

    // Transient syntax error while editing returns null instead of throwing.
    expect(extractRuntimeExports('editing.ts', 'export const broken = ')).toBeNull();
  });

  test('extractStaticImports collects runtime imports/re-exports and skips dynamic or type-only imports', () => {
    const imports = extractStaticImports(
      'entry.ts',
      `
        import type { Foo } from './types.ts';
        import { a } from './a.ts';
        export { b } from './b.ts';
        export * from './c.ts';
        export type * from './d.ts';
        const lazy = () => import('./lazy.ts');
      `,
    );
    expect(imports).toEqual(['./a.ts', './b.ts', './c.ts']);
    expect(() => extractStaticImports('bad.js', 'export const x = ;')).toThrow();
  });

  test('diskScriptFileForUrl filters special Vite queries and non-script extensions', () => {
    expect(diskScriptFileForUrl(`${BASE}src/app.tsx`, ROOT)).toBe(`${ROOT}/src/app.tsx`);
    expect(diskScriptFileForUrl(`${BASE}src/app.tsx?t=123&v=abc`, ROOT)).toBe(
      `${ROOT}/src/app.tsx`,
    );
    for (const query of [
      'raw',
      'url',
      'inline',
      'worker',
      'sharedworker',
      'commonjs-proxy',
    ]) {
      expect(diskScriptFileForUrl(`${BASE}src/app.tsx?${query}`, ROOT)).toBeNull();
    }
    expect(diskScriptFileForUrl(`${BASE}src/styles.css`, ROOT)).toBeNull();
    expect(diskScriptFileForUrl(`${BASE}src/data.json`, ROOT)).toBeNull();
    expect(diskScriptFileForUrl(`${BASE}@vite/client`, ROOT)).toBeNull();
    expect(
      diskScriptFileForUrl(`${BASE}node_modules/.vite/deps/react.js`, ROOT),
    ).toBeNull();
    expect(fileOf('/@fs/Users/example-user/x/a.tsx', ROOT)).toBe(
      '/Users/example-user/x/a.tsx',
    );
    expect(fileOf('/@fs/Users/example-user/my%20app/a.tsx', ROOT)).toBe(
      '/Users/example-user/my app/a.tsx',
    );
    expect(fileOf('/@fs/%ZZ', ROOT)).toBeNull();
    expect(fileOf('/src/a%20b.tsx', ROOT)).toBe(`${ROOT}/src/a b.tsx`);
    expect(fileOf('/src/%ZZ.tsx', ROOT)).toBeNull();
  });

  test('detectStaleModuleExports catches missing named exports and star re-export drift while tolerating type-only additions', () => {
    // Positive control: disk adds runtime export not present in served JS.
    const missing = detectStaleModuleExports(
      '/src/util.ts',
      '/repo/src/util.ts',
      'export const a = 1;\nexport const b = 2;\n',
      'export const a = 1;\n',
    );
    expect(missing.verified).toBe(false);
    expect(missing.failure?.kind).toBe('stale-module');
    expect(missing.failure?.answer).toContain('b');

    // Positive control: disk adds value `export * from` not present in served JS.
    const starDrift = detectStaleModuleExports(
      '/src/barrel.ts',
      '/repo/src/barrel.ts',
      'export * from "./a";\nexport * from "./b";\n',
      'export * from "./a";\n',
    );
    expect(starDrift.failure?.kind).toBe('stale-module');
    expect(starDrift.failure?.answer).toContain('disk=2 served=1');

    // Negative control: disk adds only TS types/interfaces/declare -> verified clean!
    const typeOnly = detectStaleModuleExports(
      '/src/util.ts',
      '/repo/src/util.ts',
      'export type Extra = string;\nexport interface Shape { x: number }\nexport declare const d: number;\nexport const a = 1;\n',
      'export const a = 1;\n',
    );
    expect(typeOnly).toEqual({ failure: null, verified: true });

    // Negative control: transient syntax error on disk -> no false positive, verified false.
    const syntaxEdit = detectStaleModuleExports(
      '/src/util.ts',
      '/repo/src/util.ts',
      'export const a = 1;\nexport const typing = ',
      'export const a = 1;\n',
    );
    expect(syntaxEdit).toEqual({ failure: null, verified: false });
  });
});

describe('real loopback HTTP walkPage with 304 cache invalidation on disk edit', () => {
  test('unchanged disk uses 304; edited disk drops If-None-Match and detects stale-module; settle window & syntax edits tolerated', async () => {
    const root = await tempRoot('desktop-dev-stale-http-');
    const srcDir = path.join(root, 'src');
    await mkdir(srcDir, { recursive: true });
    const mainFile = path.join(srcDir, 'main.ts');
    const modFile = path.join(srcDir, 'mod.ts');
    await writeFile(
      mainFile,
      'import { oldExport } from "./mod.ts";\nexport const run = () => oldExport;\n',
    );
    await writeFile(modFile, 'export const oldExport = 1;\n');
    const settledTime = new Date(Date.now() - STALE_MODULE_SETTLE_MS - 5_000);
    await utimes(mainFile, settledTime, settledTime);
    await utimes(modFile, settledTime, settledTime);

    // Real loopback HTTP server simulating Vite stuck on stale transform & ETag after missed watcher event.
    let servedModBody = 'export const oldExport = 1;\n';
    let servedModEtag = '"mod-v1"';
    const modRequests: Array<{
      readonly ifNoneMatch: string | null;
      readonly status: number;
    }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === '/') {
          return new Response('<script type="module" src="/src/main.ts"></script>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (pathname === '/src/main.ts') {
          const etag = '"main-v1"';
          if (request.headers.get('if-none-match') === etag) {
            return new Response(null, { status: 304, headers: { etag } });
          }
          return new Response(
            'import { oldExport } from "/src/mod.ts";\nexport const run = () => oldExport;\n',
            {
              status: 200,
              headers: { 'content-type': 'text/javascript', etag },
            },
          );
        }
        if (pathname === '/src/mod.ts') {
          const inm = request.headers.get('if-none-match');
          if (inm === servedModEtag) {
            modRequests.push({ ifNoneMatch: inm, status: 304 });
            return new Response(null, { status: 304, headers: { etag: servedModEtag } });
          }
          modRequests.push({ ifNoneMatch: inm, status: 200 });
          return new Response(servedModBody, {
            status: 200,
            headers: { 'content-type': 'text/javascript', etag: servedModEtag },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    try {
      const base = `http://127.0.0.1:${server.port}/`;
      const ports = httpPageWalkPorts(5_000);
      const cache: ModuleImportCache = new Map();

      // Walk 1: cold 200 walk populates cache with etag + verified diskStamp.
      const walk1 = await walkPage(base, root, ports, cache);
      expect(walk1).toEqual({ complete: true, modules: 2, failures: [] });
      expect(modRequests.at(-1)).toEqual({ ifNoneMatch: null, status: 200 });

      // Walk 2: disk unchanged -> sends If-None-Match and reuses 304 fast-path!
      const walk2 = await walkPage(base, root, ports, cache);
      expect(walk2).toEqual({ complete: true, modules: 2, failures: [] });
      expect(modRequests.at(-1)).toEqual({ ifNoneMatch: '"mod-v1"', status: 304 });

      // Edit mod.ts on disk with a fresh mtime INSIDE the settle window: tolerated, and diskStamp is NOT cached!
      await writeFile(
        modFile,
        'export const oldExport = 1;\nexport const newExport = 2;\n',
      );
      const walkSettling = await walkPage(base, root, ports, cache, { settleMs: 60_000 });
      expect(walkSettling).toEqual({ complete: true, modules: 2, failures: [] });
      expect(modRequests.at(-1)).toEqual({ ifNoneMatch: null, status: 200 });

      // Once settled (mtime older than settleMs), next walk STILL drops If-None-Match and flags stale-module!
      const walkStale = await walkPage(base, root, ports, cache, { settleMs: 0 });
      expect(walkStale.complete).toBe(true);
      if (walkStale.complete) {
        expect(walkStale.failures).toHaveLength(1);
        expect(walkStale.failures[0]?.kind).toBe('stale-module');
        expect(walkStale.failures[0]?.path).toBe('/src/mod.ts');
        expect(walkStale.failures[0]?.answer).toContain('newExport');
      }
      expect(modRequests.at(-1)).toEqual({ ifNoneMatch: null, status: 200 });

      // Negative control: once Vite serves the updated module (simulating restart/reload), walk turns healthy again!
      servedModBody = 'export const oldExport = 1;\nexport const newExport = 2;\n';
      servedModEtag = '"mod-v2"';
      const walkHealed = await walkPage(base, root, ports, cache, { settleMs: 0 });
      expect(walkHealed).toEqual({ complete: true, modules: 2, failures: [] });
    } finally {
      server.stop(true);
    }
  });

  test('classifyAnswer distinguishes outdated 504, stale-resolution rename, and code failures', async () => {
    const html = { status: 200, statusText: 'OK', contentType: 'text/html' };
    const renamedFile = `${ROOT}/src/panel.ts`;
    const exists = (file: string) => file === renamedFile;

    expect(
      classifyAnswer(
        '/src/a.ts',
        { status: 200, statusText: 'OK', contentType: 'text/javascript' },
        ROOT,
        exists,
      ),
    ).toBeNull();
    expect(
      classifyAnswer(
        '/node_modules/.vite/deps/x.js',
        { status: 504, statusText: 'Outdated Optimize Dep', contentType: '' },
        ROOT,
        exists,
      )?.kind,
    ).toBe('outdated');
    expect(classifyAnswer('/src/panel.tsx', html, ROOT, exists)).toEqual({
      path: '/src/panel.tsx',
      kind: 'stale-resolution',
      answer: '200 text/html; panel.ts exists',
    });
    expect(classifyAnswer('/src/missing.tsx', html, ROOT, exists)?.kind).toBe('code');

    // Unanswered module makes walk inconclusive.
    const ports: PageWalkPorts = {
      async get(url) {
        const { pathname } = new URL(url);
        if (pathname === '/') {
          return {
            status: 200,
            statusText: 'OK',
            contentType: 'text/html',
            etag: null,
            body: '<script type="module" src="/src/a.ts"></script>',
          };
        }
        return null;
      },
      exists: () => false,
    };
    expect(await walkPage(BASE, ROOT, ports, new Map())).toEqual({
      complete: false,
      modules: 1,
      unanswered: '/src/a.ts',
    });

    // Base URL with a pathname (/index.html) still walks same-origin /src/* imports!
    const subpathPorts: PageWalkPorts = {
      async get(url) {
        const { pathname } = new URL(url);
        if (pathname === '/index.html') {
          return {
            status: 200,
            statusText: 'OK',
            contentType: 'text/html',
            etag: null,
            body: '<script type="module" src="/src/main.ts"></script>',
          };
        }
        if (pathname === '/src/main.ts') {
          return {
            status: 200,
            statusText: 'OK',
            contentType: 'text/javascript',
            etag: null,
            body: 'import { dep } from "/src/dep.ts";\nexport const run = () => dep;\n',
          };
        }
        if (pathname === '/src/dep.ts') {
          return {
            status: 200,
            statusText: 'OK',
            contentType: 'text/javascript',
            etag: null,
            body: 'export const dep = 1;\n',
          };
        }
        return null;
      },
      exists: () => false,
    };
    expect(
      await walkPage('http://127.0.0.1:5173/index.html', ROOT, subpathPorts, new Map()),
    ).toEqual({
      complete: true,
      modules: 2,
      failures: [],
    });
  });

  test('moduleScripts parses reversed attributes, single quotes, and inline single-quoted module scripts while ignoring data-type', async () => {
    const requested: string[] = [];
    const ports: PageWalkPorts = {
      async get(url) {
        const { pathname } = new URL(url);
        requested.push(pathname);
        if (pathname === '/') {
          return {
            status: 200,
            statusText: 'OK',
            contentType: 'text/html',
            etag: null,
            body: [
              '<script src="/src/main.tsx" type="module"></script>',
              "<script src='/src/single.tsx' type='module'></script>",
              '<script data-type="module" src="/src/ignored.js"></script>',
              "<script type='module'>import '/src/from-inline.ts';</script>",
            ].join('\n'),
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          contentType: 'text/javascript',
          etag: null,
          body: 'export const ok = 1;\n',
        };
      },
      exists: () => false,
    };
    const result = await walkPage(BASE, ROOT, ports, new Map());
    expect(result).toEqual({ complete: true, modules: 3, failures: [] });
    expect(requested.slice(1).sort()).toEqual([
      '/src/from-inline.ts',
      '/src/main.tsx',
      '/src/single.tsx',
    ]);
  });
});
