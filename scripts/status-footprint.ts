import { lstat, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { measureDirectoryBytes } from '../packages/sdk/src/directory-bytes.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { readOwnerProfile } from './release-transaction/owner-profile.ts';
import type { Line } from './status-line.ts';

/**
 * The directories Bun leaves in its temporary directory when an install is stopped mid-extraction,
 * `.<hex>-<n>.<package>`. Any package's install leaves them, so the name decides whose they are.
 */
const EXTRACTION_DEBRIS = /^\.[0-9a-f]+-\d+\.(.+)$/;
/** The one package DevKit publishes; its extraction is DevKit's own, every other package's is not. */
const OWN_EXTRACTED_PACKAGE = 'stitchdevkit';
/** Roots a DevKit run owns under the temporary directory; each is removed with its run. */
const RUN_ROOT = /^(?:stitchdevkit|stitchdevkit-release|devkit-run)[-.]/;
/**
 * An account's one scratch root, `stitchdevkit-<uid>` (`run-scratch-root.ts`). Its runs are its
 * entries: the root is counted by what is inside it, not as a single run.
 */
const ACCOUNT_ROOT = /^stitchdevkit-(?:\d+|user)$/;

export type FootprintPlaces = {
  readonly temporary: string;
  readonly cache: string;
  readonly transactions: string | null;
};

/** Where this machine keeps what DevKit writes outside the checkout. */
export function footprintPlaces(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  transactions: string | null = null,
): FootprintPlaces {
  return {
    temporary: os.tmpdir(),
    cache: path.join(
      environment.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'),
      'stitchdevkit',
    ),
    transactions,
  };
}

/** The release transactions' state root from the sealed owner profile; `null` where this machine has none. */
export async function ownerStateRoot(): Promise<string | null> {
  try {
    return (await readOwnerProfile()).stateRoot;
  } catch {
    // tolerates: a machine that is not a release owner has no profile; the line then says the root is not located.
    return null;
  }
}

/** How the bytes of one place are taken; injected so a place that cannot be measured can be shown. */
export type PlaceMeasure = (place: string) => Promise<number>;

/**
 * The apparent bytes of one place: a file's size, a directory's files (a hard link once), nothing for
 * a name that is not there or a link. Counted here, not by `du`: `du -b` is GNU's, and the same
 * measurement has to answer on a Mac. A place that exists and cannot be read throws.
 */
export async function bytesOfPlace(place: string): Promise<number> {
  const found = await lstat(place).catch((cause: unknown) => {
    if (
      isMissing(cause) ||
      (cause instanceof Error && 'code' in cause && cause.code === 'ENOTDIR')
    )
      return null;
    throw cause;
  });
  if (found === null || found.isSymbolicLink()) return 0;
  if (found.isDirectory()) return measureDirectoryBytes(place, { mode: 'live' });
  return found.size;
}

/** The bytes of all `paths`, or `null` when any cannot be measured: a smaller number is never the answer. */
async function bytesOf(
  measure: PlaceMeasure,
  paths: readonly string[],
): Promise<number | null> {
  try {
    let total = 0;
    for (const place of paths) total += await measure(place);
    return total;
  } catch {
    // tolerates: an unmeasurable place makes the whole footprint unknown, which the caller reports.
    return null;
  }
}

/** What one kind of DevKit leftover occupies: how many places, and their bytes. */
export type FootprintPart = { readonly count: number; readonly bytes: number };

/**
 * What DevKit occupies on this machine outside the checkout, measured, or the reason it could
 * not be. Read-only: `readdir` and `lstat`, nothing is removed, so a reader that only watches the
 * machine (a monitor) can take it as it is.
 */
export type Footprint =
  | {
      readonly schema: 'devkit-footprint/v1';
      readonly state: 'ok';
      readonly measuredAt: string;
      readonly places: FootprintPlaces;
      /** Account scratch roots found in the temporary directory, each holding that account's runs. */
      readonly scratchRoots: readonly string[];
      /**
       * Scratch roots this reader may not list (another account's, mode 0700). They are named and
       * left out of `runs`, not counted as empty: a reader as that account, or root, sees them.
       */
      readonly unreadableRoots: readonly string[];
      /** Run directories: the entries of the scratch roots and any older top-level run roots. */
      readonly runs: FootprintPart;
      /** DevKit's own extraction leftovers (`.<hex>-<n>.stitchdevkit`). */
      readonly installDebris: FootprintPart;
      /** Other packages' extraction leftovers in the same directory: not DevKit's, named so they are not hidden. */
      readonly foreignInstallDebris: FootprintPart;
      readonly cache: { readonly bytes: number };
      /** `null` where this machine has no release owner and its transactions are not located. */
      readonly transactions: { readonly bytes: number } | null;
    }
  | {
      readonly schema: 'devkit-footprint/v1';
      readonly state: 'unknown';
      readonly measuredAt: string;
      readonly places: FootprintPlaces;
      readonly reason: string;
    };

async function runsOf(
  temporary: string,
  names: readonly string[],
): Promise<{ runs: string[]; roots: string[]; unreadable: string[] }> {
  const runs: string[] = [];
  const roots: string[] = [];
  const unreadable: string[] = [];
  for (const name of names.filter((entry) => RUN_ROOT.test(entry))) {
    const place = path.join(temporary, name);
    if (!ACCOUNT_ROOT.test(name)) {
      runs.push(place);
      continue;
    }
    try {
      for (const entry of await readdir(place)) runs.push(path.join(place, entry));
      roots.push(place);
    } catch {
      // tolerates: another account's 0700 root cannot be listed; it is named as unreadable and left out of the count, never counted as empty.
      unreadable.push(place);
    }
  }
  return { runs, roots, unreadable };
}

/**
 * The footprint as data. A place that cannot be read or measured makes the whole answer
 * `unknown` with its reason, never a smaller number.
 */
export async function measureFootprint(
  places: FootprintPlaces,
  now: () => Date = () => new Date(),
  measure: PlaceMeasure = bytesOfPlace,
): Promise<Footprint> {
  const measuredAt = now().toISOString();
  const unknown = (reason: string): Footprint => ({
    schema: 'devkit-footprint/v1',
    state: 'unknown',
    measuredAt,
    places,
    reason,
  });
  let names: string[];
  try {
    names = await readdir(places.temporary);
  } catch {
    // tolerates: an unreadable temporary directory is reported as unknown, which is what it is.
    return unknown('temporary unreadable');
  }
  const found = await runsOf(places.temporary, names);
  const own: string[] = [];
  const foreign: string[] = [];
  for (const name of names) {
    const package_ = EXTRACTION_DEBRIS.exec(name)?.[1];
    if (package_ === undefined) continue;
    (package_ === OWN_EXTRACTED_PACKAGE ? own : foreign).push(
      path.join(places.temporary, name),
    );
  }
  const [runBytes, debrisBytes, foreignBytes, cacheBytes, transactionBytes] =
    await Promise.all([
      bytesOf(measure, found.runs),
      bytesOf(measure, own),
      bytesOf(measure, foreign),
      bytesOf(measure, [places.cache]),
      places.transactions === null
        ? Promise.resolve(0)
        : bytesOf(measure, [places.transactions]),
    ]);
  if (
    runBytes === null ||
    debrisBytes === null ||
    foreignBytes === null ||
    cacheBytes === null ||
    transactionBytes === null
  )
    return unknown('size unmeasurable');
  return {
    schema: 'devkit-footprint/v1',
    state: 'ok',
    measuredAt,
    places,
    scratchRoots: found.roots,
    unreadableRoots: found.unreadable,
    runs: { count: found.runs.length, bytes: runBytes },
    installDebris: { count: own.length, bytes: debrisBytes },
    foreignInstallDebris: { count: foreign.length, bytes: foreignBytes },
    cache: { bytes: cacheBytes },
    transactions: places.transactions === null ? null : { bytes: transactionBytes },
  };
}

const gibibytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

/**
 * What DevKit occupies on this machine outside the checkout, in one line.
 *
 * The temporary directory is counted by what a run left in it (its own roots and DevKit's Bun extraction
 * directories; other packages' are reported apart), not by what else lives there; the cache and the release transactions are counted whole.
 * A place that cannot be measured makes the line `unknown`, never a smaller number.
 */
export async function readFootprint(
  places: FootprintPlaces,
  measure: PlaceMeasure = bytesOfPlace,
): Promise<Line> {
  const footprint = await measureFootprint(places, undefined, measure);
  if (footprint.state === 'unknown')
    return { subject: 'devkit footprint', state: 'unknown', detail: footprint.reason };
  const pieces = [
    `run roots ${footprint.runs.count} (${gibibytes(footprint.runs.bytes)})`,
    `install debris ${footprint.installDebris.count} (${gibibytes(footprint.installDebris.bytes)})`,
    ...(footprint.foreignInstallDebris.count > 0
      ? [
          `other packages' extraction ${footprint.foreignInstallDebris.count} (${gibibytes(footprint.foreignInstallDebris.bytes)}), not DevKit's`,
        ]
      : []),
    `cache ${gibibytes(footprint.cache.bytes)}`,
    footprint.transactions === null
      ? 'release transactions not located'
      : `release transactions ${gibibytes(footprint.transactions.bytes)}`,
    ...(footprint.unreadableRoots.length > 0
      ? [
          `${footprint.unreadableRoots.length} scratch root(s) not readable here, not counted`,
        ]
      : []),
  ];
  return { subject: 'devkit footprint', state: 'ok', detail: pieces.join(', ') };
}

/**
 * `bun scripts/status-footprint.ts --json`: the footprint of this machine as one JSON object on
 * standard output, for a monitor to read. It removes nothing and has no mutating mode; the exit
 * code is 0 for a measured footprint and 2 for an unknown one, as `bun run status` answers.
 */
if (import.meta.main) {
  if (Bun.argv.slice(2).join(' ') !== '--json') {
    console.error('usage: bun scripts/status-footprint.ts --json');
    process.exit(64);
  }
  const footprint = await measureFootprint(
    footprintPlaces(Bun.env, await ownerStateRoot()),
  );
  console.log(JSON.stringify(footprint));
  process.exit(footprint.state === 'ok' ? 0 : 2);
}
