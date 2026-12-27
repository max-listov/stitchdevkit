import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { keyedCacheEntries, removeEntriesBeyond } from './cache-entries.ts';
import { hashOutputTrees } from './candidate.ts';
import { operatorLine } from './command-output.ts';
import { installRelevantBytes } from './install-inputs.ts';
import { pathExists } from './layout.ts';

const GateCacheManifestSchema = z.object({
  schemaVersion: z.literal(1),
  key: Sha256HexSchema,
  outputs: z.record(z.string(), Sha256HexSchema),
});

export interface GateCacheOutcome {
  id: string;
  hit: boolean;
  /** Why restoration was not attempted; absent when the entry was looked for. */
  skipped?: 'full-plan';
}

/** One outcome as an operator reads it: the cache, whether its tool ran warm, and why not. */
export function describeGateCacheOutcome(outcome: GateCacheOutcome): string {
  if (outcome.hit) return `${outcome.id} warm`;
  return outcome.skipped === 'full-plan'
    ? `${outcome.id} cold (a full plan is proven from scratch)`
    : `${outcome.id} cold`;
}

type GateCache = RepositoryReleaseProject['gateCaches'][number];

/*
 * The cache key binds everything that may change what the tool would compute:
 * the suite (this engine's version travels in the runner), the gate identity,
 * and the declared key files — a consumer lists its tsconfig and the manifest
 * pinning the tool's version there. Any mismatch is a cold run, never a guess.
 */
async function cacheKey(input: {
  cache: GateCache;
  releaseRoot: string;
  runnerSha256?: string;
}): Promise<string> {
  const hash = createHash('sha256');
  hash.update(Bun.version);
  hash.update('\0');
  hash.update(input.runnerSha256 ?? 'local-runner');
  hash.update('\0');
  hash.update(
    canonicalJson({
      id: input.cache.id,
      gate: input.cache.gate,
      candidatePath: input.cache.candidatePath,
    }),
  );
  for (const keyFile of [...input.cache.keyFiles].sort()) {
    hash.update(keyFile);
    hash.update('\0');
    hash.update(
      installRelevantBytes(
        keyFile,
        await readFile(path.join(input.releaseRoot, keyFile)),
      ),
    );
    hash.update('\0');
  }
  return hash.digest('hex');
}

function entryPaths(stateRoot: string, cache: GateCache, key: string) {
  const root = path.join(stateRoot, cache.statePath, key);
  return { root, manifest: path.join(root, '.gate-cache-manifest.json') };
}

/**
 * Restore declared gate tool caches into the candidate before the gate waves.
 *
 * The gate still executes in full — the cache is the tool's own input, never
 * evidence. Every doubt resolves to a cold run: a full plan skips restoration
 * by rule (the from-scratch proof exists by construction) and says so in its
 * outcome, so a project does not declare a cache its ordinary release never
 * uses without being told; a missing, mismatched or unreadable entry is
 * silently a cold run for that gate.
 *
 * `stateRoot` is the node's state on a node and the operator's local-check
 * state on the machine that runs source gates: one key, one manifest and one
 * pruning rule in both places.
 */
export async function restoreGateCaches(input: {
  project: RepositoryReleaseProject;
  releaseRoot: string;
  stateRoot: string;
  runnerSha256?: string;
  planKind: 'full' | 'selective' | 'no-op' | null;
  plannedGates: readonly string[] | null;
}): Promise<GateCacheOutcome[]> {
  const outcomes: GateCacheOutcome[] = [];
  for (const cache of input.project.gateCaches) {
    if (input.plannedGates && !input.plannedGates.includes(cache.gate)) continue;
    if (input.planKind === 'full') {
      const skipped: GateCacheOutcome = {
        id: cache.id,
        hit: false,
        skipped: 'full-plan',
      };
      operatorLine(`→ ${describeGateCacheOutcome(skipped)}: gate cache not restored`);
      outcomes.push(skipped);
      continue;
    }
    const key = await cacheKey({ ...input, cache });
    const paths = entryPaths(input.stateRoot, cache, key);
    let hit = false;
    if ((await pathExists(paths.root)) && (await pathExists(paths.manifest))) {
      try {
        const manifest = GateCacheManifestSchema.parse(
          JSON.parse(await readFile(paths.manifest, 'utf8')),
        );
        const observed = await hashOutputTrees(paths.root, [cache.candidatePath], {
          project: input.project,
        });
        if (
          manifest.key === key &&
          canonicalJson(observed) === canonicalJson(manifest.outputs)
        ) {
          const target = path.join(input.releaseRoot, cache.candidatePath);
          await rm(target, { recursive: true, force: true });
          await mkdir(path.dirname(target), { recursive: true });
          await cp(path.join(paths.root, cache.candidatePath), target, {
            recursive: true,
            verbatimSymlinks: true,
          });
          hit = true;
        }
      } catch {
        /*
         * Rule three: any doubt about the cache is a cold run, never a verdict. A copy that
         * stopped midway is removed, or the tool would run on half of its state.
         */
        hit = false;
        await rm(path.join(input.releaseRoot, cache.candidatePath), {
          recursive: true,
          force: true,
        });
      }
    }
    operatorLine(`${hit ? '✓' : '→'} ${cache.id}: ${hit ? 'warm' : 'cold'} gate cache`);
    outcomes.push({ id: cache.id, hit });
  }
  return outcomes;
}

/**
 * Publish declared gate caches from a candidate whose gate waves went green,
 * then remove them from the candidate: a tool's cache is an accelerator, not a
 * release artifact, and must not enter the candidate digest. Entries beyond
 * `retainedEntries` are pruned newest-use first.
 */
export async function saveGateCaches(input: {
  project: RepositoryReleaseProject;
  releaseRoot: string;
  stateRoot: string;
  runnerSha256?: string;
}): Promise<void> {
  for (const cache of input.project.gateCaches) {
    const source = path.join(input.releaseRoot, cache.candidatePath);
    if (!(await pathExists(source))) continue;
    const key = await cacheKey({ ...input, cache });
    const paths = entryPaths(input.stateRoot, cache, key);
    await rm(paths.root, { recursive: true, force: true });
    const staging = `${paths.root}.saving-${process.pid}`;
    await rm(staging, { recursive: true, force: true });
    await mkdirExactMode(path.dirname(staging), { mode: 0o750, recursive: true });
    const target = path.join(staging, cache.candidatePath);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(source, target, { recursive: true, verbatimSymlinks: true });
    const manifest = GateCacheManifestSchema.parse({
      schemaVersion: 1,
      key,
      outputs: await hashOutputTrees(staging, [cache.candidatePath], {
        project: input.project,
      }),
    });
    await Bun.write(
      path.join(staging, '.gate-cache-manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await rename(staging, paths.root);
    await rm(source, { recursive: true, force: true });

    const cacheRoot = path.join(input.stateRoot, cache.statePath);
    await removeEntriesBeyond(
      cacheRoot,
      await keyedCacheEntries(cacheRoot),
      cache.retainedEntries,
    );
  }
}
