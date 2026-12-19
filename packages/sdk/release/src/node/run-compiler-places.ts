import { chown, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { cgroupMemoryLimitMb } from '../../../src/cgroup-memory-limit.ts';
import {
  ambientEnvironmentWithoutInspector,
  type CommandEnvironment,
  declaredEnvironment,
} from '../../../src/command.ts';
import {
  COMPILER_SLOT_COUNT,
  COMPILER_SLOT_COUNT_ENVIRONMENT,
  COMPILER_SLOTS_ENVIRONMENT,
  COMPILER_WEIGHT_LOG_ENVIRONMENT,
} from '../../../src/compiler-admission.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { acquireRunScratch } from '../../../src/run-scratch.ts';
import type { RunScratchAccount } from '../../../src/run-scratch-root.ts';
import { resolveCacheBaseDirectory } from './bun-test-timings.ts';

/*
 * The compiler places of one run. Every process a run starts (the workers of `bun test
 * --parallel`, the shards of `--shards`, whatever a command starts) shares one directory of places,
 * so a run holds as many compilers at once as its memory takes, not as many per process. How many
 * that is follows from what a compiler weighs: declared (`--compiler-memory-mb`), measured by the
 * last run of the same command (the holders write what they started, `compiler-weight.ts`), or
 * assumed above the heaviest compiler measured so far. The decision is printed with its numbers.
 *
 * A run whose environment already names places (the gate, or an outer run) keeps them.
 */

/** Optional directory key substituted for `cwd` when a command runs in an ephemeral snapshot. */
export const COMPILER_PROFILE_CWD_ENVIRONMENT = 'DEVKIT_COMPILER_PROFILE_CWD';
/** Optional directory where compiler place profiles live directly, overriding the account cache path. */
export const COMPILER_PLACE_CACHE_DIR_ENVIRONMENT = 'DEVKIT_COMPILER_PLACE_CACHE_DIR';

/**
 * A compiler nothing has measured: above the heaviest measured on a node, the library emit of this
 * package at 2805 to 2854 MiB (a `tsc` checking an installed consumer took 1.76 to 1.94 GiB).
 */
const ASSUMED_PLACE_MB = 3_072;
/**
 * The part of a run's memory its compilers may hold; the rest is the processes that start them.
 * Measured: three compilers of 1.85 GiB beside their `bun test` held 5.9 of a 9 GiB envelope.
 */
const COMPILER_SHARE = 2 / 3;
/** No compiler weighs less than a `tsc` that only starts, whatever a short hold measured. */
const MEASURED_FLOOR_MB = 256;
/**
 * A place weighs this much over the peak a run measured: the holds are sampled once a second, so
 * the true peak sits above the sampled one, and two runs of one command measured 2263 and 2175 MiB.
 */
const MEASURED_MARGIN = 1.25;

type CompilerPlaceWeightSource =
  'declared' | 'measured' | 'measured-unfinished' | 'assumed';

export interface CompilerPlaceWeight {
  mb: number;
  source: CompilerPlaceWeightSource;
  /** The sampled peak the weight was taken from, when it was measured. */
  peakMb?: number;
}

const CompilerPlaceProfileSchema = z.strictObject({
  version: z.literal(2),
  /** The heaviest compiler the run measured, in MiB. */
  placeMb: z.number().int().positive(),
  /** Whether the run that measured it reached its end; one that did not never lowers the weight. */
  complete: z.boolean(),
});
type CompilerPlaceProfile = z.infer<typeof CompilerPlaceProfileSchema>;

interface CompilerPlaceDecision {
  places: number;
  memoryLimitMb: number | null;
  weight: CompilerPlaceWeight;
}

/** What one place is taken to weigh, and why. */
export function compilerPlaceWeight(input: {
  declaredMb?: number | undefined;
  measured: CompilerPlaceProfile | null;
}): CompilerPlaceWeight {
  if (input.declaredMb !== undefined) return { mb: input.declaredMb, source: 'declared' };
  if (input.measured !== null)
    return {
      mb: Math.max(
        MEASURED_FLOOR_MB,
        Math.ceil(input.measured.placeMb * MEASURED_MARGIN),
      ),
      source: input.measured.complete ? 'measured' : 'measured-unfinished',
      peakMb: input.measured.placeMb,
    };
  return { mb: ASSUMED_PLACE_MB, source: 'assumed' };
}

/**
 * The profile a run leaves: a run that reached its end says what it measured; one that did not
 * keeps the heavier of its peak and the weight already kept, so a run cut short by a failure or a
 * kill before its heaviest compiler never makes the next one take more places than fit.
 */
export function nextCompilerPlaceProfile(
  kept: CompilerPlaceProfile | null,
  measuredMb: number,
  complete: boolean,
): CompilerPlaceProfile {
  if (complete || kept === null) return { version: 2, placeMb: measuredMb, complete };
  return measuredMb > kept.placeMb
    ? { version: 2, placeMb: measuredMb, complete: false }
    : kept;
}

/** How many places a run with this memory holds: at least one, never more than the compiler cap. */
export function decideCompilerPlaces(
  memoryLimitMb: number | null,
  weight: CompilerPlaceWeight,
): number {
  if (memoryLimitMb === null) return COMPILER_SLOT_COUNT;
  const fit = Math.floor((memoryLimitMb * COMPILER_SHARE) / weight.mb);
  return Math.max(1, Math.min(COMPILER_SLOT_COUNT, fit));
}

const SOURCE_WORDS: Record<CompilerPlaceWeightSource, string> = {
  declared: 'declared',
  measured: 'measured by the last run',
  'measured-unfinished': 'measured by a run that did not finish',
  assumed: 'assumed until a run measures it',
};

/** `→ compiler places: N (envelope …, per place … <source>)`, printed before the command starts. */
export function describeCompilerPlaces(decision: CompilerPlaceDecision): string {
  const envelope =
    decision.memoryLimitMb === null
      ? 'no envelope'
      : `envelope ${decision.memoryLimitMb} MiB`;
  const peak =
    decision.weight.peakMb === undefined
      ? ''
      : `, peak ${decision.weight.peakMb} MiB + ${Math.round((MEASURED_MARGIN - 1) * 100)} %`;
  return `→ compiler places: ${decision.places} (${envelope}, per place ${decision.weight.mb} MiB ${SOURCE_WORDS[decision.weight.source]}${peak})`;
}

function compilerPlaceProfileFileName(cwd: string, argv: readonly string[]): string {
  return `${sha256Hex(JSON.stringify([cwd, argv]))}.json`;
}

/** Where the compiler weight of one command in one directory is kept, under the account's cache. */
export function compilerPlaceProfilePath(
  cacheBase: string,
  cwd: string,
  argv: readonly string[],
): string {
  return path.join(
    cacheBase,
    'stitchdevkit',
    'compiler-place-memory',
    compilerPlaceProfileFileName(cwd, argv),
  );
}

/**
 * Resolve the compiler place profile file for a run, honouring narrow overrides for ephemeral
 * snapshot checkouts (`DEVKIT_COMPILER_PROFILE_CWD`) and explicit cache directories
 * (`DEVKIT_COMPILER_PLACE_CACHE_DIR`) without widening global `XDG_CACHE_HOME`.
 */
export function resolveCompilerPlaceProfilePath(
  environment: Readonly<Record<string, string | undefined>>,
  cwd: string,
  argv: readonly string[],
): string | null {
  const profileCwd = environment[COMPILER_PROFILE_CWD_ENVIRONMENT]?.trim() || cwd;
  const overrideDir = environment[COMPILER_PLACE_CACHE_DIR_ENVIRONMENT]?.trim();
  if (overrideDir && path.isAbsolute(overrideDir))
    return path.join(overrideDir, compilerPlaceProfileFileName(profileCwd, argv));
  const cacheBase = resolveCacheBaseDirectory(environment);
  return cacheBase === null
    ? null
    : compilerPlaceProfilePath(cacheBase, profileCwd, argv);
}

async function readPlaceProfile(
  file: string | null,
): Promise<CompilerPlaceProfile | null> {
  if (file === null) return null;
  // tolerates: no profile is a command nothing has measured; any other read error is thrown.
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  const parsed = CompilerPlaceProfileSchema.safeParse(
    text === null ? null : parseJsonOrNull(text),
  );
  return parsed.success ? parsed.data : null;
}

/** The heaviest hold in a run's weight log, or `null` when no hold measured anything. */
async function heaviestHoldMb(logFile: string): Promise<number | null> {
  // tolerates: a run whose compilers all finished between samples leaves no log.
  const text = await readFile(logFile, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return '';
    throw error;
  });
  let heaviest = 0;
  for (const line of text.split('\n')) {
    const entry = z
      .looseObject({ peakMb: z.number().int().positive() })
      .safeParse(parseJsonOrNull(line));
    if (entry.success) heaviest = Math.max(heaviest, entry.data.peakMb);
  }
  return heaviest === 0 ? null : heaviest;
}

/**
 * Run `action` with the run's compiler places named in `additions`, decided from the run's memory
 * and the weight of a place, and keep what the run measured for the next one.
 */
export async function withRunCompilerPlaces<T>(
  input: {
    environment: Readonly<Record<string, string | undefined>>;
    cwd: string;
    argv: readonly string[];
    /** The run's own memory limit, when it has one; the tighter cgroup limit is read too. */
    memoryMb: number | null;
    declaredMb?: number | undefined;
    report: (line: string) => void;
    readCgroupMemoryLimitMb?: () => Promise<number | null>;
    /**
     * A directory the run already shares with every process it starts, to hold the places in
     * instead of a scratch of their own, and the account it was handed to when the run started as
     * root for one: the places and the weight log are handed to that account too, so a privileged
     * holder and an unprivileged one take the same places and neither finds them closed to it.
     */
    within?: { directory: string; owner: RunScratchAccount | null };
  },
  action: (additions: Record<string, string>) => Promise<T>,
): Promise<T> {
  const named = input.environment[COMPILER_SLOTS_ENVIRONMENT];
  if (named !== undefined && named !== '') return action({});
  const profile = resolveCompilerPlaceProfilePath(
    input.environment,
    input.cwd,
    input.argv,
  );
  const cgroupMb = await (input.readCgroupMemoryLimitMb ?? cgroupMemoryLimitMb)();
  const limits = [input.memoryMb, cgroupMb].filter(
    (mb): mb is number => mb !== null && Number.isFinite(mb) && mb > 0,
  );
  const memoryLimitMb = limits.length > 0 ? Math.min(...limits) : null;
  const kept = await readPlaceProfile(profile);
  const weight = compilerPlaceWeight({ declaredMb: input.declaredMb, measured: kept });
  const places = decideCompilerPlaces(memoryLimitMb, weight);
  input.report(describeCompilerPlaces({ places, memoryLimitMb, weight }));
  const scratch =
    input.within === undefined
      ? await acquireRunScratch({ prefix: 'compiler-places', handleSignals: false })
      : null;
  const holder =
    scratch?.root ?? path.join(input.within?.directory ?? '', 'compiler-places');
  const weightLog = path.join(holder, 'weights.jsonl');
  const placesRoot = path.join(holder, 'places');
  if (input.within !== undefined) {
    await mkdir(placesRoot, { recursive: true });
    await writeFile(weightLog, '');
    const owner = input.within.owner;
    if (owner !== null)
      for (const made of [holder, placesRoot, weightLog])
        await chown(made, owner.uid, owner.gid);
  }
  let complete = false;
  try {
    const result = await action({
      [COMPILER_SLOTS_ENVIRONMENT]: placesRoot,
      [COMPILER_SLOT_COUNT_ENVIRONMENT]: String(places),
      [COMPILER_WEIGHT_LOG_ENVIRONMENT]: weightLog,
    });
    complete = true;
    return result;
  } finally {
    try {
      const measured = await heaviestHoldMb(weightLog);
      if (profile !== null && measured !== null) {
        await mkdirExactMode(path.dirname(profile), { mode: 0o700, recursive: true });
        await writeFileAtomic(
          profile,
          `${JSON.stringify(nextCompilerPlaceProfile(kept, measured, complete))}\n`,
          { mode: 0o600 },
        );
      }
    } finally {
      await scratch?.release();
    }
  }
}

/** The names of a command's environment, whichever way it is given. */
export function environmentRecord(
  environment: CommandEnvironment,
): Readonly<Record<string, string | undefined>> {
  return environment === 'ambient' ? Bun.env : environment.declared;
}

/** `environment` with the run's compiler places in it. */
export function withPlacesNamed(
  environment: CommandEnvironment,
  additions: Record<string, string>,
): CommandEnvironment {
  if (Object.keys(additions).length === 0) return environment;
  return environment === 'ambient'
    ? ambientEnvironmentWithoutInspector(additions)
    : declaredEnvironment({ ...environment.declared, ...additions });
}
