import { existsSync } from 'node:fs';
import path from 'node:path';
import { readTextOrNull, statOrNull } from '../../../src/fs-presence.ts';
import { detectStaleModuleExports, extractStaticImports } from './vite-exports.ts';

/**
 * Static module graph walker for a supervised Vite dev server.
 *
 * Detects three classes of failures that outlive page reloads and are healed by restarting Vite:
 * - `outdated`: `504 Outdated Optimize Dep` from a rewritten pre-bundle cache;
 * - `stale-resolution`: a renamed module extension whose old path answers HTML/404 while the
 *   sibling extension exists on disk;
 * - `stale-module`: a disk script whose runtime exports diverged from what Vite serves (for
 *   example after a missed filesystem watcher event under heavy load).
 */

export type ModuleFailureKind = 'outdated' | 'stale-resolution' | 'stale-module' | 'code';

export interface ModuleFailure {
  readonly path: string;
  readonly kind: ModuleFailureKind;
  readonly answer: string;
}

export type PageWalk =
  | {
      readonly complete: true;
      readonly modules: number;
      readonly failures: readonly ModuleFailure[];
    }
  | {
      readonly complete: false;
      readonly modules: number;
      readonly unanswered: string;
    };

export interface ModuleAnswer {
  readonly status: number;
  readonly statusText: string;
  readonly contentType: string;
  readonly etag: string | null;
  readonly body: string;
}

export interface DiskFileStat {
  readonly size: number;
  readonly mtimeMs: number;
}

export interface PageWalkPorts {
  get(url: string, etag: string | null): Promise<ModuleAnswer | null>;
  exists(file: string): boolean;
  statDisk?(file: string): Promise<DiskFileStat | null>;
  readDisk?(file: string): Promise<string | null>;
  now?(): number;
}

export interface ModuleImportCacheEntry {
  readonly etag: string;
  readonly imports: readonly string[];
  readonly diskStamp: string | null;
}

/** Per-URL cache of static imports, ETag, and verified disk `size:mtimeMs` stamp. */
export type ModuleImportCache = Map<string, ModuleImportCacheEntry>;

export interface WalkPageOptions {
  readonly settleMs?: number;
}

/** Default settle window after a file's mtime before flagging a served-vs-disk export mismatch. */
export const STALE_MODULE_SETTLE_MS = 2_000;

const SCRIPT_EXTENSIONS: readonly string[] = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mts',
  '.mjs',
];
const ALLOWED_DISK_CHECK_QUERY_PARAMS: ReadonlySet<string> = new Set(['t', 'v']);
const CONCURRENCY = 8;

function readHtmlAttribute(attrs: string, name: string): string | null {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`,
    'iu',
  );
  const match = pattern.exec(attrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

function moduleScripts(
  html: string,
  base: string,
): { readonly sources: string[]; readonly inline: string[] } {
  const sources: string[] = [];
  const inline: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)) {
    const attrs = match[1] ?? '';
    const type = readHtmlAttribute(attrs, 'type');
    if (type?.trim().toLowerCase() !== 'module') continue;
    const src = readHtmlAttribute(attrs, 'src');
    if (src !== null && src !== '') {
      sources.push(new URL(src, base).href);
    } else if (src === null) {
      inline.push(match[2] ?? '');
    }
  }
  return { sources, inline };
}

/** Resolve a Vite module pathname (`/@fs/...` or root-relative) to a disk file path, or `null`. */
export function fileOf(urlPath: string, root: string): string | null {
  if (urlPath.startsWith('/@fs/')) {
    try {
      return decodeURIComponent(urlPath.slice('/@fs'.length));
    } catch {
      // tolerates: malformed percent-encoding in /@fs/ module path cannot map to a disk file.
      return null;
    }
  }
  if (urlPath.startsWith('/@') || urlPath.startsWith('/node_modules/')) return null;
  try {
    return path.join(root, decodeURIComponent(urlPath));
  } catch {
    // tolerates: malformed percent-encoding in module pathname cannot map to a disk file.
    return null;
  }
}

/**
 * Whether a module URL is eligible for served-vs-disk runtime export comparison: must resolve to
 * a script extension on disk and carry only empty or HMR/version query params (`t`, `v`), never
 * special Vite asset/worker transforms (`?raw`, `?url`, `?inline`, `?worker`, `?sharedworker`,
 * `?commonjs-proxy`).
 */
export function diskScriptFileForUrl(url: string, root: string): string | null {
  const parsed = new URL(url);
  for (const key of parsed.searchParams.keys()) {
    if (!ALLOWED_DISK_CHECK_QUERY_PARAMS.has(key)) return null;
  }
  const file = fileOf(parsed.pathname, root);
  if (file === null) return null;
  return SCRIPT_EXTENSIONS.includes(path.extname(file)) ? file : null;
}

function renamedTo(file: string, exists: (file: string) => boolean): string | null {
  const extension = path.extname(file);
  if (!SCRIPT_EXTENSIONS.includes(extension)) return null;
  const stem = file.slice(0, -extension.length);
  return (
    SCRIPT_EXTENSIONS.filter((other) => other !== extension)
      .map((other) => stem + other)
      .find(exists) ?? null
  );
}

/** Classify a non-304 HTTP response from Vite into a failure kind or `null` when healthy. */
export function classifyAnswer(
  urlPath: string,
  answer: Pick<ModuleAnswer, 'status' | 'statusText' | 'contentType'>,
  root: string,
  exists: (file: string) => boolean,
): ModuleFailure | null {
  const script = /javascript/u.test(answer.contentType);
  if (answer.status === 200 && script) return null;
  const said =
    answer.status === 200
      ? `200 ${answer.contentType || 'without a type'}`
      : `${answer.status} ${answer.statusText}`.trim();
  if (answer.status === 504) return { path: urlPath, kind: 'outdated', answer: said };
  if (answer.status === 404 || (answer.status === 200 && !script)) {
    const file = fileOf(urlPath, root);
    const renamed = file && !exists(file) ? renamedTo(file, exists) : null;
    if (renamed) {
      return {
        path: urlPath,
        kind: 'stale-resolution',
        answer: `${said}; ${path.basename(renamed)} exists`,
      };
    }
  }
  return { path: urlPath, kind: 'code', answer: said };
}

function defaultStatDisk(file: string): Promise<DiskFileStat | null> {
  return statOrNull(file).then((metadata) =>
    metadata === null ? null : { size: metadata.size, mtimeMs: metadata.mtimeMs },
  );
}

/**
 * Walk the page's static module graph starting at `base` (with Vite root `root`).
 * Sends `If-None-Match` only when the disk `size:mtimeMs` stamp has not moved since the last
 * verified check; drops `etag` when disk changed so Vite's `304` cache cannot mask a stale module.
 */
export async function walkPage(
  base: string,
  root: string,
  ports: PageWalkPorts,
  cache: ModuleImportCache,
  options: WalkPageOptions = {},
): Promise<PageWalk> {
  const settleMs = options.settleMs ?? STALE_MODULE_SETTLE_MS;
  const statDisk = ports.statDisk ?? defaultStatDisk;
  const readDisk = ports.readDisk ?? readTextOrNull;
  const now = ports.now ?? (() => Date.now());
  const baseOrigin = new URL(base).origin;

  const document = await ports.get(base, null);
  if (!document) return { complete: false, modules: 0, unanswered: '/' };
  if (document.status !== 200) {
    return {
      complete: true,
      modules: 0,
      failures: [
        {
          path: '/',
          kind: 'code',
          answer: `${document.status} ${document.statusText}`.trim(),
        },
      ],
    };
  }

  const { sources, inline } = moduleScripts(document.body, base);
  const inlineImports: string[] = [];
  for (const code of inline) {
    try {
      for (const spec of extractStaticImports('inline.js', code)) {
        inlineImports.push(new URL(spec, base).href);
      }
    } catch {
      // tolerates: non-standard inline module script in document; external scripts are still walked.
    }
  }
  const queue = [...sources, ...inlineImports];
  const seen = new Set(queue);
  const failures: ModuleFailure[] = [];
  let unanswered: string | null = null;

  async function visit(url: string): Promise<void> {
    const urlPath = new URL(url).pathname;
    const known = cache.get(url);
    const diskFile = diskScriptFileForUrl(url, root);
    const diskStat = diskFile === null ? null : await statDisk(diskFile);
    const currentDiskStamp =
      diskStat === null ? null : `${diskStat.size}:${diskStat.mtimeMs}`;
    const diskChanged =
      known !== undefined &&
      currentDiskStamp !== null &&
      known.diskStamp !== currentDiskStamp;
    const requestEtag = known && !diskChanged ? known.etag : null;

    const answer = await ports.get(url, requestEtag);
    if (!answer) {
      unanswered ??= urlPath;
      return;
    }

    let imports: readonly string[];
    if (answer.status === 304 && known && !diskChanged) {
      imports = known.imports;
    } else {
      const failure = classifyAnswer(urlPath, answer, root, ports.exists);
      if (failure) {
        cache.delete(url);
        failures.push(failure);
        return;
      }
      try {
        imports = extractStaticImports('served.js', answer.body);
      } catch (error) {
        failures.push({
          path: urlPath,
          kind: 'code',
          answer: `200 does not parse: ${error instanceof Error ? error.message : String(error)}`,
        });
        return;
      }

      let verifiedDiskStamp: string | null =
        diskFile === null ? null : (known?.diskStamp ?? null);
      if (diskFile !== null && diskStat !== null && currentDiskStamp !== null) {
        if (now() - diskStat.mtimeMs >= settleMs) {
          const diskSource = await readDisk(diskFile);
          if (diskSource !== null) {
            const stale = detectStaleModuleExports(
              urlPath,
              diskFile,
              diskSource,
              answer.body,
            );
            if (stale.failure !== null) {
              cache.delete(url);
              failures.push(stale.failure);
              return;
            }
            if (stale.verified) verifiedDiskStamp = currentDiskStamp;
          }
        }
      }

      if (answer.etag) {
        cache.set(url, {
          etag: answer.etag,
          imports,
          diskStamp: verifiedDiskStamp,
        });
      }
    }

    for (const spec of imports) {
      if (!(spec.startsWith('/') || spec.startsWith('.'))) continue;
      const next = new URL(spec, url).href;
      if (new URL(next).origin !== baseOrigin || seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }

  while (queue.length > 0 && !unanswered) {
    await Promise.all(queue.splice(0, CONCURRENCY).map(visit));
  }
  if (unanswered) return { complete: false, modules: seen.size, unanswered };
  return { complete: true, modules: seen.size, failures };
}

/** Build HTTP `PageWalkPorts` backed by `fetch` and host disk reads. */
export function httpPageWalkPorts(timeoutMs: number): PageWalkPorts {
  return {
    async get(url, etag) {
      try {
        const response = await fetch(url, {
          headers: etag ? { 'if-none-match': etag } : {},
          signal: AbortSignal.timeout(timeoutMs),
        });
        return {
          status: response.status,
          statusText: response.statusText,
          contentType: response.headers.get('content-type') ?? '',
          etag: response.headers.get('etag'),
          body: response.status === 304 ? '' : await response.text(),
        };
      } catch {
        // tolerates: refused connection or expired probe deadline means no answer for this walk.
        return null;
      }
    },
    exists: existsSync,
    statDisk: defaultStatDisk,
    readDisk: readTextOrNull,
    now: () => Date.now(),
  };
}
