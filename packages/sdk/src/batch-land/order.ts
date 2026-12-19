import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../fs-presence.ts';
import { moduleSpecifiers, type SourceSpecifier } from '../module-specifiers.ts';
import type { BatchLandBrokenCycle, BatchLandWarning } from './contract.ts';
import { comparePaths } from './paths.ts';
import { loadWorkspacePackages, specifierCandidateBases } from './workspace.ts';

export interface OrderBatchWritePathsOptions {
  readonly paths: readonly string[];
  readonly checkoutRoot: string;
  readonly readSource: (relativePath: string) => Promise<string | null>;
}

export interface OrderBatchWritePathsResult {
  readonly writeOrder: readonly string[];
  readonly brokenCycles: readonly BatchLandBrokenCycle[];
  readonly warnings: readonly BatchLandWarning[];
}

const JS_TS_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

/**
 * Imports that name an asset, not a module: the specifier is the file, and no `x.png.ts` or
 * `x.png/index.ts` is looked for beside it. Reading `x.png/index.ts` failed with `ENOTDIR`, and the
 * whole check of a batch that reached an image import with it.
 */
const ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.bmp',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp3',
  '.mp4',
  '.webm',
  '.wav',
  '.ogg',
  '.wasm',
  '.html',
  '.txt',
  '.md',
]);

const MAX_BARREL_HOPS = 4;

/**
 * A candidate module's text, or null when no file is there. A candidate under a path that is a
 * file (`ENOTDIR`) or that is itself a directory (`EISDIR`) is no module either.
 */
async function readModuleCandidate(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ENOTDIR' || error.code === 'EISDIR') return null;
    }
    throw error;
  }
}

interface DependencyEdge {
  readonly exporter: string;
  readonly importer: string;
  specifier: string;
  edgeKind: 'type-only' | 'runtime';
}

function isJsTsPath(relativePath: string): boolean {
  return JS_TS_EXTENSIONS.has(path.posix.extname(relativePath).toLowerCase());
}

function candidateFilePaths(base: string): string[] {
  const normalized = path.posix.normalize(base).replace(/^\.\//u, '');
  if (normalized === '' || normalized === '.' || normalized.startsWith('..')) return [];
  const candidates: string[] = [normalized];
  if (ASSET_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase()))
    return candidates;
  if (normalized.endsWith('.js')) {
    const stem = normalized.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.jsx`);
  } else if (normalized.endsWith('.jsx')) {
    const stem = normalized.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  } else if (normalized.endsWith('.mjs')) {
    candidates.push(`${normalized.slice(0, -4)}.mts`);
  } else if (normalized.endsWith('.cjs')) {
    candidates.push(`${normalized.slice(0, -4)}.cts`);
  }
  candidates.push(
    `${normalized}.ts`,
    `${normalized}.tsx`,
    `${normalized}.mts`,
    `${normalized}.cts`,
    `${normalized}.js`,
    `${normalized}.jsx`,
    `${normalized}.mjs`,
    `${normalized}.cjs`,
    `${normalized}.json`,
    `${normalized}/index.ts`,
    `${normalized}/index.tsx`,
    `${normalized}/index.mts`,
    `${normalized}/index.cts`,
    `${normalized}/index.js`,
    `${normalized}/index.jsx`,
    `${normalized}/index.mjs`,
    `${normalized}/index.cjs`,
  );
  return [...new Set(candidates)];
}

function findPrecedencePath(
  start: string,
  goal: string,
  outgoing: ReadonlyMap<string, ReadonlySet<string>>,
  unemitted: ReadonlySet<string>,
): string[] | null {
  const queue: string[] = [start];
  const parent = new Map<string, string | null>([[start, null]]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    if (current === goal) {
      const pathNodes: string[] = [];
      let cursor: string | null = goal;
      while (cursor !== null) {
        pathNodes.push(cursor);
        cursor = parent.get(cursor) ?? null;
      }
      return pathNodes.reverse();
    }
    const neighbors = [...(outgoing.get(current) ?? [])].sort(comparePaths);
    for (const next of neighbors) {
      if (!unemitted.has(next) || parent.has(next)) continue;
      parent.set(next, current);
      queue.push(next);
    }
  }
  return null;
}

function selectCycleEdgeToBreak(
  edges: ReadonlyMap<string, DependencyEdge>,
  outgoing: ReadonlyMap<string, ReadonlySet<string>>,
  unemitted: ReadonlySet<string>,
): { readonly edge: DependencyEdge; readonly cycle: string[] } | null {
  const candidates = [...edges.values()]
    .filter((edge) => unemitted.has(edge.exporter) && unemitted.has(edge.importer))
    .sort((left, right) => {
      if (left.edgeKind !== right.edgeKind) return left.edgeKind === 'type-only' ? -1 : 1;
      const byImporter = comparePaths(left.importer, right.importer);
      return byImporter !== 0 ? byImporter : comparePaths(left.exporter, right.exporter);
    });

  for (const edge of candidates) {
    const precedencePath = findPrecedencePath(
      edge.importer,
      edge.exporter,
      outgoing,
      unemitted,
    );
    if (precedencePath !== null) {
      // `precedencePath` runs importer -> ... -> exporter; reversing yields import direction.
      const importChain = [...precedencePath].reverse();
      return { edge, cycle: [edge.importer, ...importChain] };
    }
  }
  return null;
}

function runKahnSort(
  nodes: readonly string[],
  edges: Map<string, DependencyEdge>,
): { readonly writeOrder: string[]; readonly brokenCycles: BatchLandBrokenCycle[] } {
  const outgoing = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    outgoing.set(node, new Set<string>());
    inDegree.set(node, 0);
  }
  for (const edge of edges.values()) {
    outgoing.get(edge.exporter)?.add(edge.importer);
    inDegree.set(edge.importer, (inDegree.get(edge.importer) ?? 0) + 1);
  }

  const ready = nodes.filter((node) => (inDegree.get(node) ?? 0) === 0);
  const unemitted = new Set(nodes);
  const writeOrder: string[] = [];
  const brokenCycles: BatchLandBrokenCycle[] = [];

  while (writeOrder.length < nodes.length) {
    if (ready.length === 0) {
      const chosen = selectCycleEdgeToBreak(edges, outgoing, unemitted);
      if (chosen === null) break;
      const { edge, cycle } = chosen;
      edges.delete(`${edge.exporter}\0${edge.importer}`);
      outgoing.get(edge.exporter)?.delete(edge.importer);
      const nextDegree = (inDegree.get(edge.importer) ?? 1) - 1;
      inDegree.set(edge.importer, nextDegree);
      brokenCycles.push({
        from: edge.importer,
        to: edge.exporter,
        specifier: edge.specifier,
        edgeKind: edge.edgeKind,
        cycle,
      });
      if (nextDegree === 0) {
        ready.push(edge.importer);
        ready.sort(comparePaths);
      }
      continue;
    }
    const next = ready.shift();
    if (next === undefined) break;
    unemitted.delete(next);
    writeOrder.push(next);
    const dependents = [...(outgoing.get(next) ?? [])].sort(comparePaths);
    for (const dependent of dependents) {
      if (!unemitted.has(dependent)) continue;
      const nextDegree = (inDegree.get(dependent) ?? 1) - 1;
      inDegree.set(dependent, nextDegree);
      if (nextDegree === 0) {
        ready.push(dependent);
        ready.sort(comparePaths);
      }
    }
  }
  return { writeOrder, brokenCycles };
}

/**
 * Order batch write paths so exporters land before importers.
 *
 * Parses only JS/TS files via `moduleSpecifiers`, resolves relative and monorepo workspace
 * imports (including transitive hops through existing barrels), records syntax errors in
 * `warnings`, and breaks cycles deterministically with `type-only` edges preferred first.
 */
export async function orderBatchWritePaths(
  options: OrderBatchWritePathsOptions,
): Promise<OrderBatchWritePathsResult> {
  const nodes = [...new Set(options.paths)].sort(comparePaths);
  const batchSet = new Set(nodes);
  const warnings: BatchLandWarning[] = [];
  if (nodes.length === 0) return { writeOrder: [], brokenCycles: [], warnings };

  const workspacePackages = await loadWorkspacePackages(
    options.checkoutRoot,
    nodes,
    batchSet,
    options.readSource,
    warnings,
  );

  const parsedCache = new Map<string, SourceSpecifier[] | null>();
  const existingFileCache = new Map<string, string | null>();

  const readCheckoutTextCached = async (relativePath: string): Promise<string | null> => {
    const cached = existingFileCache.get(relativePath);
    if (cached !== undefined) return cached;
    const text = await readModuleCandidate(
      path.join(options.checkoutRoot, ...relativePath.split('/')),
    );
    existingFileCache.set(relativePath, text);
    return text;
  };

  const parseFileSpecifiers = async (
    relativePath: string,
    source: string,
    recordWarning: boolean,
  ): Promise<SourceSpecifier[]> => {
    const cached = parsedCache.get(relativePath);
    if (cached !== undefined) return cached ?? [];
    try {
      const specs = moduleSpecifiers(relativePath, source);
      parsedCache.set(relativePath, specs);
      return specs;
    } catch (error) {
      parsedCache.set(relativePath, null);
      if (recordWarning) {
        warnings.push({
          code: 'parse-failed',
          path: relativePath,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      return [];
    }
  };

  const edges = new Map<string, DependencyEdge>();
  const addDependency = (
    exporter: string,
    importer: string,
    specifier: string,
    typeOnly: boolean,
  ): void => {
    if (exporter === importer) return;
    const key = `${exporter}\0${importer}`;
    const existing = edges.get(key);
    const kind = typeOnly ? 'type-only' : 'runtime';
    if (existing === undefined) {
      edges.set(key, { exporter, importer, specifier, edgeKind: kind });
    } else if (existing.edgeKind === 'type-only' && kind === 'runtime') {
      existing.edgeKind = 'runtime';
      existing.specifier = specifier;
    }
  };

  const resolveTransitive = async (
    originImporter: string,
    originSpecifier: string,
    currentFile: string,
    rawSpecifier: string,
    inheritedTypeOnly: boolean,
    depth: number,
    visited: Map<string, 'runtime' | 'type-only'>,
  ): Promise<void> => {
    const bases = specifierCandidateBases(currentFile, rawSpecifier, workspacePackages);
    const candidateLists = bases.map((base) => candidateFilePaths(base));
    for (const candidates of candidateLists) {
      const batchMatch = candidates.find((candidate) => batchSet.has(candidate));
      if (batchMatch !== undefined) {
        addDependency(batchMatch, originImporter, originSpecifier, inheritedTypeOnly);
        return;
      }
    }
    if (depth >= MAX_BARREL_HOPS) return;
    const nextKind: 'runtime' | 'type-only' = inheritedTypeOnly ? 'type-only' : 'runtime';
    for (const candidates of candidateLists) {
      for (const candidate of candidates) {
        if (!isJsTsPath(candidate)) continue;
        const previousKind = visited.get(candidate);
        if (
          previousKind === 'runtime' ||
          (previousKind === 'type-only' && nextKind === 'type-only')
        ) {
          return;
        }
        const diskText = await readCheckoutTextCached(candidate);
        if (diskText === null) continue;
        visited.set(candidate, nextKind);
        const nested = await parseFileSpecifiers(candidate, diskText, false);
        for (const spec of nested) {
          await resolveTransitive(
            originImporter,
            originSpecifier,
            candidate,
            spec.value,
            inheritedTypeOnly || spec.typeOnly,
            depth + 1,
            visited,
          );
        }
        return;
      }
    }
  };

  for (const importer of nodes) {
    if (!isJsTsPath(importer)) continue;
    const source = await options.readSource(importer);
    if (source === null) continue;
    const specs = await parseFileSpecifiers(importer, source, true);
    for (const spec of specs) {
      await resolveTransitive(
        importer,
        spec.value,
        importer,
        spec.value,
        spec.typeOnly,
        0,
        new Map<string, 'runtime' | 'type-only'>([[importer, 'runtime']]),
      );
    }
  }

  const sorted = runKahnSort(nodes, edges);
  return {
    writeOrder: sorted.writeOrder,
    brokenCycles: sorted.brokenCycles,
    warnings,
  };
}
