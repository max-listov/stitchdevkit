import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess } from './run-process.ts';

/**
 * A loopback npm registry. It serves real packed archives under their own name and version,
 * stand-in packages whose versions, tags and deprecations a test chooses, and passes every other
 * request to `upstream` unchanged — or answers 404 when there is none, so a test that must not
 * reach the network cannot. It records every request it is asked, with the credential it carried.
 */

/** Where the public npm registry is, for a registry that passes on what it does not serve. */
const PUBLIC_NPM_REGISTRY = 'https://registry.npmjs.org';

/** The registry of a gate run that installs unpublished packages from their tree (`gate-tree-packages.ts`). */
export const TREE_NPM_REGISTRY_ENVIRONMENT = 'DEVKIT_TEST_NPM_REGISTRY';

export interface PackedArchive {
  archivePath: string;
  name: string;
  version: string;
}

/**
 * A package the registry invents: its versions, each with an optional deprecation, a publish time
 * (the document's `time`) and a tarball the registry does not have (`tarball: 'missing'`), and its
 * tags.
 */
export interface StandInPackage {
  name: string;
  versions: Readonly<
    Record<string, { deprecated?: string; publishedAt?: string; tarball?: 'missing' }>
  >;
  distTags: Readonly<Record<string, string>>;
  /** Bytes of filler in the package document, for a package whose full document is large. */
  documentPadding?: number;
}

interface RegistryRequest {
  path: string;
  authorization: string | null;
}

export interface PackageRegistry {
  url: string;
  requests: RegistryRequest[];
  /**
   * Why the upstream registry could not be reached, once it could not: the first failure, naming
   * the upstream and its cause. Every request passed on after it is answered 502 with this reason at
   * once, so an installation that needs the network fails in seconds and says where it could not go.
   */
  upstreamFailure(): string | null;
  close(): void;
}

/** How long a request passed upstream may take; the server keeps an idle client longer than this. */
const UPSTREAM_TIMEOUT_MS = 20_000;
const SERVER_IDLE_TIMEOUT_SECONDS = 60;

const ArchiveManifestSchema = z
  .object({
    name: z.string(),
    version: z.string(),
    dependencies: z.record(z.string(), z.string()).optional(),
    peerDependencies: z.record(z.string(), z.string()).optional(),
    peerDependenciesMeta: z.record(z.string(), z.unknown()).optional(),
    optionalDependencies: z.record(z.string(), z.string()).optional(),
    bin: z.record(z.string(), z.string()).optional(),
  })
  .loose();

/** The manifest a packed archive carries in `package/package.json`. */
export async function archiveManifest(archivePath: string) {
  const text = await requireProcess(
    ['tar', '-xzOf', archivePath, 'package/package.json'],
    path.dirname(archivePath),
    { exact: true },
  );
  return ArchiveManifestSchema.parse(JSON.parse(text));
}

function writeField(tar: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1)
    tar[offset + index] = text.charCodeAt(index);
}

/** A valid gzipped ustar archive holding only `package/package.json` naming `name@version`. */
export function minimalPackageArchive(name: string, version: string): Uint8Array {
  const body = new TextEncoder().encode(`${JSON.stringify({ name, version })}\n`);
  const tar = new Uint8Array(2048);
  writeField(tar, 0, 'package/package.json');
  writeField(tar, 100, '0000644\x000000000\x000000000\x00');
  writeField(
    tar,
    124,
    `${body.byteLength.toString(8).padStart(11, '0')}\x0000000000000\x00        0`,
  );
  writeField(tar, 257, 'ustar\x0000');
  const sum = tar.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  writeField(tar, 148, `${sum.toString(8).padStart(6, '0')}\0 `);
  tar.set(body, 512);
  return Bun.gzipSync(tar);
}

interface ServedVersion {
  /** `null` when the registry names the tarball and does not have it. */
  bytes: Uint8Array | null;
  publishedAt?: string;
  /** The version document; its tarball is named by the registry's address, known once it listens. */
  document: (base: string) => Record<string, unknown>;
}

interface ServedPackage {
  versions: Map<string, ServedVersion>;
  distTags: Record<string, string>;
  padding: string;
}

function integrityOf(bytes: Uint8Array): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function tarballPath(name: string, version: string): string {
  return `/tarballs/${encodeURIComponent(name)}/${version}.tgz`;
}

async function servedArchives(
  archives: readonly PackedArchive[],
  served: Map<string, ServedPackage>,
): Promise<void> {
  for (const archive of archives) {
    const bytes = new Uint8Array(await readFile(archive.archivePath));
    const manifest = await archiveManifest(archive.archivePath);
    const entry: ServedPackage = served.get(archive.name) ?? {
      versions: new Map(),
      distTags: {},
      padding: '',
    };
    entry.versions.set(archive.version, {
      bytes,
      document: (base) => ({
        name: manifest.name,
        version: manifest.version,
        ...(manifest.dependencies ? { dependencies: manifest.dependencies } : {}),
        ...(manifest.peerDependencies
          ? { peerDependencies: manifest.peerDependencies }
          : {}),
        /* Without it every optional peer is installed: a consumer of 0.2 GiB became one of 1.3 GiB. */
        ...(manifest.peerDependenciesMeta
          ? { peerDependenciesMeta: manifest.peerDependenciesMeta }
          : {}),
        ...(manifest.optionalDependencies
          ? { optionalDependencies: manifest.optionalDependencies }
          : {}),
        ...(manifest.bin ? { bin: manifest.bin } : {}),
        dist: {
          integrity: integrityOf(bytes),
          tarball: `${base}${tarballPath(archive.name, archive.version)}`,
        },
      }),
    });
    entry.distTags.latest = archive.version;
    served.set(archive.name, entry);
  }
}

function servedStandIns(
  packages: readonly StandInPackage[],
  served: Map<string, ServedPackage>,
): void {
  for (const standIn of packages) {
    const versions = new Map<string, ServedVersion>();
    for (const [version, meta] of Object.entries(standIn.versions)) {
      const bytes = minimalPackageArchive(standIn.name, version);
      versions.set(version, {
        bytes: meta.tarball === 'missing' ? null : bytes,
        ...(meta.publishedAt === undefined ? {} : { publishedAt: meta.publishedAt }),
        document: (base) => ({
          name: standIn.name,
          version,
          ...(meta.deprecated === undefined ? {} : { deprecated: meta.deprecated }),
          dist: {
            integrity: integrityOf(bytes),
            tarball: `${base}${tarballPath(standIn.name, version)}`,
          },
        }),
      });
    }
    served.set(standIn.name, {
      versions,
      distTags: { ...standIn.distTags },
      padding: 'x'.repeat(standIn.documentPadding ?? 0),
    });
  }
}

/** The upstream document of a package with the versions laid over it, theirs replaced. */
async function withOverlay(
  passed: Response,
  overlay: ServedPackage,
  base: string,
): Promise<Uint8Array> {
  const document = z
    .looseObject({ versions: z.record(z.string(), z.unknown()) })
    .parse(await passed.json());
  for (const [version, served] of overlay.versions)
    document.versions[version] = served.document(base);
  return new TextEncoder().encode(JSON.stringify(document));
}

/** Response headers that describe the upstream transfer rather than the body passed on. */
const TRANSFER_HEADERS = ['content-encoding', 'content-length', 'transfer-encoding'];

function answerServed(
  served: Map<string, ServedPackage>,
  pathname: string,
  base: string,
): Response | null {
  const tarball = /^\/tarballs\/([^/]+)\/([^/]+)\.tgz$/u.exec(pathname);
  if (tarball?.[1] && tarball[2]) {
    const entry = served.get(decodeURIComponent(tarball[1]))?.versions.get(tarball[2]);
    return entry?.bytes
      ? new Response(Buffer.from(entry.bytes), {
          headers: { 'content-type': 'application/octet-stream' },
        })
      : new Response('not found', { status: 404 });
  }
  const decoded = decodeURIComponent(pathname.slice(1));
  const latest = decoded.endsWith('/latest');
  const name = latest ? decoded.slice(0, -'/latest'.length) : decoded;
  const entry = served.get(name);
  if (entry === undefined) return null;
  if (latest) {
    const version = entry.distTags.latest;
    const document = version === undefined ? undefined : entry.versions.get(version);
    return document === undefined
      ? new Response('not found', { status: 404 })
      : Response.json(document.document(base));
  }
  return Response.json({
    name,
    ...(entry.padding === '' ? {} : { readme: entry.padding }),
    'dist-tags': entry.distTags,
    time: Object.fromEntries(
      [...entry.versions].flatMap(([version, served]) =>
        served.publishedAt === undefined ? [] : [[version, served.publishedAt]],
      ),
    ),
    versions: Object.fromEntries(
      [...entry.versions].map(([version, document]) => [
        version,
        document.document(base),
      ]),
    ),
  });
}

/**
 * Start the registry. A package name it serves is answered only from what it was given, so an
 * installation cannot take the public release of the same name by accident. With `authorization`
 * every request that does not carry exactly that header is refused with 401, as a private
 * registry refuses an anonymous client.
 */
export async function startPackageRegistry(input: {
  archives?: readonly PackedArchive[];
  packages?: readonly StandInPackage[];
  /** Versions laid over the upstream's own of the same package; its other versions stay. */
  overlays?: readonly PackedArchive[];
  upstream?: string | null;
  authorization?: string;
}): Promise<PackageRegistry> {
  const overlays = new Map<string, ServedPackage>();
  await servedArchives(input.overlays ?? [], overlays);
  const served = new Map<string, ServedPackage>();
  await servedArchives(input.archives ?? [], served);
  servedStandIns(input.packages ?? [], served);
  const upstream =
    input.upstream === undefined
      ? (Bun.env[TREE_NPM_REGISTRY_ENVIRONMENT] ?? PUBLIC_NPM_REGISTRY)
      : input.upstream;
  const requests: RegistryRequest[] = [];
  let upstreamFailure: string | null = null;
  type CachedUpstreamResponse = {
    readonly status: number;
    readonly headers: ReadonlyArray<[string, string]>;
    readonly body: Uint8Array;
  };
  const upstreamCache = new Map<string, Promise<CachedUpstreamResponse | null>>();
  const unreachable = () =>
    new Response(upstreamFailure, {
      status: 502,
      headers: { 'content-type': 'text/plain' },
    });
  const server: Bun.Server<undefined> = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS,
    async fetch(request): Promise<Response> {
      const url = new URL(request.url);
      const authorization = request.headers.get('authorization');
      requests.push({ path: url.pathname, authorization });
      if (input.authorization !== undefined && authorization !== input.authorization)
        return new Response('unauthorized', { status: 401 });
      const tarball = /^\/tarballs\/([^/]+)\//u.exec(url.pathname)?.[1];
      if (tarball !== undefined && overlays.has(decodeURIComponent(tarball)))
        return (
          answerServed(overlays, url.pathname, `http://127.0.0.1:${server.port}`) ??
          new Response('not found', { status: 404 })
        );
      const answer = answerServed(
        served,
        url.pathname,
        `http://127.0.0.1:${server.port}`,
      );
      if (answer !== null) return answer;
      const overlay = overlays.get(decodeURIComponent(url.pathname.slice(1)));
      if (upstream === null) return new Response('not found', { status: 404 });
      if (upstreamFailure !== null) return unreachable();
      const accept = request.headers.get('accept');
      const cacheKey =
        request.method === 'GET' ? `${url.pathname}${url.search}\0${accept ?? ''}` : null;
      const fetchUpstream = async (): Promise<CachedUpstreamResponse | null> => {
        try {
          const passed = await fetch(`${upstream}${url.pathname}${url.search}`, {
            headers: accept ? { accept } : {},
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          const headers = new Headers(passed.headers);
          for (const header of TRANSFER_HEADERS) headers.delete(header);
          const entry: CachedUpstreamResponse = {
            status: passed.status,
            headers: [...headers.entries()],
            body:
              overlay !== undefined && passed.ok
                ? await withOverlay(passed, overlay, `http://127.0.0.1:${server.port}`)
                : new Uint8Array(await passed.arrayBuffer()),
          };
          if (cacheKey !== null && passed.status !== 200) upstreamCache.delete(cacheKey);
          return entry;
        } catch (error) {
          if (cacheKey !== null) upstreamCache.delete(cacheKey);
          upstreamFailure ??= `registry-upstream-unreachable: ${upstream}${url.pathname}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
          return null;
        }
      };
      let pending = cacheKey !== null ? upstreamCache.get(cacheKey) : undefined;
      if (pending === undefined) {
        pending = fetchUpstream();
        if (cacheKey !== null) upstreamCache.set(cacheKey, pending);
      }
      const result = await pending;
      if (result === null) return unreachable();
      return new Response(Buffer.from(result.body), {
        status: result.status,
        headers: new Headers([...result.headers]),
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    upstreamFailure: () => upstreamFailure,
    close: () => server.stop(true),
  };
}
