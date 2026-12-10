import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { evaluateOutdatedRows } from '../src/deps/outdated-check.ts';
import { DEFAULT_NPM_REGISTRY } from '../src/deps/registry-config.ts';
import {
  fetchNpmRegistryMetadata,
  isDeprecatedVersion,
  REGISTRY_LATEST_MAX_RESPONSE_BYTES,
  REGISTRY_PACKUMENT_MAX_RESPONSE_BYTES,
  type RegistryPackageMetadata,
} from '../src/deps/stable-registry.ts';
import { chooseUpgradeTarget } from '../src/deps/upgrade-target.ts';

const tempRoot = temporaryRoots();

/** The version a dependency at the lowest version moves to: the latest stable release. */
function latestStableIn(metadata: RegistryPackageMetadata): string | null {
  const decision = chooseUpgradeTarget({ current: '0.0.0', metadata });
  return decision.kind === 'upgrade' ? decision.version : null;
}

function startRegistryServer(handler: (request: Request, pathname: string) => Response) {
  const requests: Array<{ readonly pathname: string; readonly accept: string | null }> =
    [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const pathname = new URL(request.url).pathname;
      requests.push({ pathname, accept: request.headers.get('accept') });
      return handler(request, pathname);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port ?? 0}`,
    requests,
    stop: () => server.stop(true),
  };
}

function buildOversizedPackumentJson(input: {
  readonly targetBytes: number;
  readonly latestTag: string;
  readonly versions: Readonly<Record<string, { readonly deprecated?: string }>>;
}): string {
  const versionEntries: Record<string, Record<string, unknown>> = {};
  for (const [version, meta] of Object.entries(input.versions)) {
    versionEntries[version] = {
      name: '@example/big-rc',
      version,
      ...(meta.deprecated === undefined ? {} : { deprecated: meta.deprecated }),
      dist: { tarball: `https://registry.example.invalid/${version}.tgz` },
    };
  }
  const padChunk = 'x'.repeat(1024);
  let counter = 0;
  let total = 0;
  while (total < input.targetBytes) {
    const devVersion = `8.0.0-dev.${counter}`;
    versionEntries[devVersion] = {
      name: '@example/big-rc',
      version: devVersion,
      dist: { integrity: padChunk },
    };
    total += 1100;
    counter += 1;
  }
  return JSON.stringify({
    name: '@example/big-rc',
    'dist-tags': { latest: input.latestTag },
    versions: versionEntries,
  });
}

describe('fetchNpmRegistryMetadata fast-path and bounded fallback', () => {
  test('exposes 2 MiB /latest and 128 MiB packument defaults', () => {
    expect(REGISTRY_LATEST_MAX_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
    expect(REGISTRY_PACKUMENT_MAX_RESPONSE_BYTES).toBe(128 * 1024 * 1024);
  });

  test('resolves clean stable /<pkg>/latest without fetching the full packument', async () => {
    const server = startRegistryServer((_req, pathname) => {
      if (pathname === '/@example%2Fbig-client/latest') {
        return Response.json({
          name: '@example/big-client',
          version: '7.10.1',
          dist: { tarball: 'https://registry.example.invalid/7.10.1.tgz' },
        });
      }
      if (pathname === '/nameless-pkg/latest') {
        return Response.json({ version: '3.0.0' });
      }
      return new Response('full packument must not be requested', { status: 500 });
    });
    try {
      const metadata = await fetchNpmRegistryMetadata('@example/big-client', {
        registryUrl: server.url,
      });
      expect(latestStableIn(metadata)).toBe('7.10.1');
      expect(metadata).toEqual({
        'dist-tags': { latest: '7.10.1' },
        versions: { '7.10.1': {} },
        complete: false,
      });
      const nameless = await fetchNpmRegistryMetadata('nameless-pkg', {
        registryUrl: server.url,
      });
      expect(latestStableIn(nameless)).toBe('3.0.0');
      expect(server.requests).toEqual([
        { pathname: '/@example%2Fbig-client/latest', accept: 'application/json' },
        { pathname: '/nameless-pkg/latest', accept: 'application/json' },
      ]);
    } finally {
      server.stop();
    }
  });

  test('falls back to a >32 MiB abbreviated packument when /latest is prerelease and strips unknown fields', async () => {
    const hugePackument = buildOversizedPackumentJson({
      targetBytes: 34 * 1024 * 1024,
      latestTag: '8.0.0-rc.40',
      versions: {
        '7.9.0': {},
        '7.10.1': {},
        '8.0.0-rc.40': {},
      },
    });
    expect(Buffer.byteLength(hugePackument)).toBeGreaterThan(32 * 1024 * 1024);

    const server = startRegistryServer((_req, pathname) => {
      if (pathname === '/@example%2Fbig-rc/latest') {
        return Response.json({
          name: '@example/big-rc',
          version: '8.0.0-rc.40',
        });
      }
      if (pathname === '/@example%2Fbig-rc') {
        return new Response(hugePackument, {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('404', { status: 404 });
    });
    try {
      const metadata = await fetchNpmRegistryMetadata('@example/big-rc', {
        registryUrl: server.url,
      });
      expect(latestStableIn(metadata)).toBe('7.10.1');
      expect(Object.keys(metadata.versions?.['7.10.1'] ?? {})).toEqual([]);
      expect(server.requests).toEqual([
        { pathname: '/@example%2Fbig-rc/latest', accept: 'application/json' },
        {
          pathname: '/@example%2Fbig-rc',
          accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9',
        },
      ]);
    } finally {
      server.stop();
    }
  }, 30_000);

  test('falls back to full packument when /latest is deprecated, unsupported, mismatched, invalid JSON, or oversized', async () => {
    const fallbackStatuses: readonly number[] = [400, 404, 405, 406, 501];
    const server = startRegistryServer((_req, pathname) => {
      if (pathname === '/dep-pkg/latest') {
        return Response.json({
          name: 'dep-pkg',
          version: '1000.0.0',
          deprecated: 'Accidental publication',
        });
      }
      if (pathname === '/dep-pkg') {
        return Response.json({
          'dist-tags': { latest: '1000.0.0' },
          versions: {
            '0.88.1': {},
            '1000.0.0': { deprecated: 'Accidental publication' },
          },
        });
      }
      for (const status of fallbackStatuses) {
        if (pathname === `/status-${status}/latest`) {
          return new Response('unsupported', { status });
        }
        if (pathname === `/status-${status}`) {
          return Response.json({
            'dist-tags': { latest: '1.2.3' },
            versions: { '1.2.3': {} },
          });
        }
      }
      if (pathname === '/wrong-name/latest') {
        return Response.json({ name: 'other-pkg', version: '9.9.9' });
      }
      if (pathname === '/bad-json/latest') {
        return new Response('not json', { status: 200 });
      }
      if (pathname === '/bad-utf8-latest/latest') {
        return new Response(new Uint8Array([0xff, 0xfe, 0x80]), { status: 200 });
      }
      if (pathname === '/chunked-latest/latest') {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode('{"version":"2.0.0","pad":"'));
            controller.enqueue(enc.encode('p'.repeat(1024)));
            controller.enqueue(enc.encode('"}'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (pathname === '/huge-latest/latest') {
        return Response.json({
          name: 'huge-latest',
          version: '2.0.0',
          readme: 'r'.repeat(4096),
        });
      }
      if (
        pathname === '/wrong-name' ||
        pathname === '/bad-json' ||
        pathname === '/bad-utf8-latest' ||
        pathname === '/chunked-latest' ||
        pathname === '/huge-latest'
      ) {
        return Response.json({
          'dist-tags': { latest: '1.5.0' },
          versions: { '1.5.0': {} },
        });
      }
      if (pathname === '/bad-utf8-packument/latest') {
        return new Response('404', { status: 404 });
      }
      if (pathname === '/bad-utf8-packument') {
        return new Response(new Uint8Array([0xff, 0xfe, 0x80]), { status: 200 });
      }
      return new Response('404', { status: 404 });
    });
    try {
      const depMeta = await fetchNpmRegistryMetadata('dep-pkg', {
        registryUrl: server.url,
      });
      expect(latestStableIn(depMeta)).toBe('0.88.1');
      expect(isDeprecatedVersion(depMeta, '1000.0.0')).toBe(true);

      for (const status of fallbackStatuses) {
        const meta = await fetchNpmRegistryMetadata(`status-${status}`, {
          registryUrl: server.url,
        });
        expect(latestStableIn(meta)).toBe('1.2.3');
      }

      for (const pkgName of [
        'wrong-name',
        'bad-json',
        'bad-utf8-latest',
        'chunked-latest',
        'huge-latest',
      ]) {
        const meta = await fetchNpmRegistryMetadata(pkgName, {
          registryUrl: server.url,
          maxLatestBytes: 256,
        });
        expect(latestStableIn(meta)).toBe('1.5.0');
      }

      const clampedMeta = await fetchNpmRegistryMetadata('chunked-latest', {
        registryUrl: server.url,
        maxLatestBytes: 8192,
        maxPackumentBytes: 512,
      });
      expect(latestStableIn(clampedMeta)).toBe('1.5.0');

      await expect(
        fetchNpmRegistryMetadata('bad-utf8-packument', { registryUrl: server.url }),
      ).rejects.toThrow('is not valid UTF-8');
    } finally {
      server.stop();
    }
  });

  test('fails fast on auth/server errors and aborted signals without retrying the full packument', async () => {
    const server = startRegistryServer((_req, pathname) => {
      if (pathname === '/private-pkg/latest')
        return new Response('denied', { status: 401 });
      if (pathname === '/broken-pkg/latest') return new Response('boom', { status: 503 });
      return new Response('fallback should not run', { status: 200 });
    });
    try {
      await expect(
        fetchNpmRegistryMetadata('private-pkg', { registryUrl: server.url }),
      ).rejects.toThrow('HTTP 401');
      await expect(
        fetchNpmRegistryMetadata('broken-pkg', { registryUrl: server.url }),
      ).rejects.toThrow('HTTP 503');
      expect(server.requests.map((r) => r.pathname)).toEqual([
        '/private-pkg/latest',
        '/broken-pkg/latest',
      ]);

      const controller = new AbortController();
      controller.abort(new Error('caller cancelled'));
      await expect(
        fetchNpmRegistryMetadata('private-pkg', {
          registryUrl: server.url,
          signal: controller.signal,
        }),
      ).rejects.toThrow('Failed to fetch registry metadata for private-pkg');
      expect(server.requests).toHaveLength(2);
    } finally {
      server.stop();
    }
  });

  test('enforces bounded memory caps on packument responses via Content-Length, chunked streams, and option validation', async () => {
    const oversizedPayload = JSON.stringify({
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { pad: 'a'.repeat(4096) } },
    });
    const encoder = new TextEncoder();
    const server = startRegistryServer((_req, pathname) => {
      if (pathname.endsWith('/latest')) {
        return new Response('404', { status: 404 });
      }
      if (pathname === '/cl-overflow') {
        return new Response(oversizedPayload, {
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(oversizedPayload)),
          },
        });
      }
      if (pathname === '/chunked-overflow') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let index = 0; index < 8; index += 1) {
              controller.enqueue(encoder.encode('b'.repeat(512)));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('404', { status: 404 });
    });
    try {
      await expect(
        fetchNpmRegistryMetadata('cl-overflow', {
          registryUrl: server.url,
          maxPackumentBytes: 1024,
        }),
      ).rejects.toThrow(/exceeded 1024 bytes \(Content-Length: \d+\)/);

      await expect(
        fetchNpmRegistryMetadata('chunked-overflow', {
          registryUrl: server.url,
          maxPackumentBytes: 1024,
        }),
      ).rejects.toThrow('registry metadata for chunked-overflow exceeded 1024 bytes');

      for (const bad of [0, -1, 1.5, Number.NaN]) {
        await expect(
          fetchNpmRegistryMetadata('cl-overflow', {
            registryUrl: server.url,
            maxPackumentBytes: bad,
          }),
        ).rejects.toThrow('Invalid maxPackumentBytes');
        await expect(
          fetchNpmRegistryMetadata('cl-overflow', {
            registryUrl: server.url,
            maxLatestBytes: bad,
          }),
        ).rejects.toThrow('Invalid maxLatestBytes');
      }
    } finally {
      server.stop();
    }
  });
});

describe('evaluateOutdatedRows cache refresh for lightweight /latest entries', () => {
  test('refreshes cached metadata once when bun outdated reports a newer latest version not present in cache', async () => {
    const evalRoot = await tempRoot('devkit-deps-cache-refresh-');
    const manifest = {
      absolutePath: path.join(evalRoot, 'package.json'),
      relativePath: 'package.json',
      workspaceRelDir: null,
      packageName: 'example-app',
      rawText: '{}',
      indent: '  ',
      trailingNewline: true,
      data: {},
    };
    const fetched: string[] = [];
    const metadataCache = new Map<string, RegistryPackageMetadata>([
      ['already-known', { 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': {} } }],
      [
        'newly-deprecated',
        { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } },
      ],
      ['moving-pkg', { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } }],
    ]);

    const evaluated = await evaluateOutdatedRows({
      rows: [
        {
          packageName: 'already-known',
          registryName: 'already-known',
          section: 'dependencies',
          current: '1.5.0',
          update: '1.5.0',
          latest: '2.0.0',
          latestHeldByReleaseAge: false,
          workspace: null,
        },
        {
          packageName: 'newly-deprecated',
          registryName: 'newly-deprecated',
          section: 'dependencies',
          current: '1.0.0',
          update: '1.0.0',
          latest: '1.0.1',
          latestHeldByReleaseAge: false,
          workspace: null,
        },
        {
          packageName: 'moving-pkg',
          registryName: 'moving-pkg',
          section: 'dependencies',
          current: '1.0.0',
          update: '1.0.0',
          latest: '1.0.1',
          latestHeldByReleaseAge: false,
          workspace: '@example/a',
        },
        {
          packageName: 'moving-pkg',
          registryName: 'moving-pkg',
          section: 'dependencies',
          current: '1.0.0',
          update: '1.0.0',
          latest: '1.0.1',
          latestHeldByReleaseAge: false,
          workspace: '@example/b',
        },
      ],
      pins: undefined,
      manifests: [manifest],
      metadataCache,
      fetchRegistryMetadata: async (packageName) => {
        fetched.push(packageName);
        if (packageName === 'moving-pkg') {
          return {
            'dist-tags': { latest: '1.0.2' },
            versions: { '1.0.2': {} },
          };
        }
        return {
          'dist-tags': { latest: '1.0.1' },
          versions: {
            '1.0.0': {},
            '1.0.1': { deprecated: 'Pulled right after publish' },
          },
        };
      },
      registryFor: () => ({ url: DEFAULT_NPM_REGISTRY, authorization: null }),
    });

    expect(fetched).toEqual(['newly-deprecated', 'moving-pkg']);
    expect(evaluated.exempted).toHaveLength(1);
    expect(evaluated.exempted[0]?.row.packageName).toBe('newly-deprecated');
    expect(evaluated.remainingUnpinnedStable.map((row) => row.packageName)).toEqual([
      'already-known',
      'moving-pkg',
      'moving-pkg',
    ]);
  });
});
