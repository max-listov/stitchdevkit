import { lstat, mkdir, readdir, readFile, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { commandText, runFiniteCommand } from '../../../src/index.ts';
import {
  type EntryWriteAge,
  type EntryWriteAgeOptions,
  latestEntryWriteAge,
} from './build-directory-age.ts';
import { resolveBuildDirectory, userCacheRoots } from './build-directory-target.ts';

/** The file beside the node's run policy that names how full its disk may get. */
export const NODE_DISK_GUARD_FILE = 'disk-guard.json';
/** The directory of a project's DevKit declarations and receipts, relative to its root. */
const PROJECT_DEVKIT_DIRECTORY = '.devkit';
/** Where a project declares the directories its builds fill, relative to its root. */
export const PROJECT_BUILD_DIRECTORIES_FILE = path.join(
  PROJECT_DEVKIT_DIRECTORY,
  'build-directories.json',
);
/** The quota of a build directory when neither the project nor the node names one. */
export const DEFAULT_BUILD_DIRECTORY_QUOTA_GB = 20;

const GIB = 1024 ** 3;
/** Projects one refusal names. */
const NAMED_DIRECTORIES = 8;
/** Removed or skipped entries named inline in one quota report line. */
const NAMED_QUOTA_ENTRIES = 8;
const MEASURE_TIMEOUT_MS = 120_000;

/**
 * How full a node's disk may get before a heavy run is refused.
 *
 * A file of its own beside the run policy, as every later addition there is: the policy files are
 * read strictly by every DevKit installed on the node, and a key an older one does not know would
 * make its runs refuse the whole policy.
 */
export const NodeDiskGuardSchema = z.strictObject({
  schema: z.literal('node-disk-guard/v1'),
  /** Free space on the filesystem a run works in, below which the run is not started. */
  minFreeGb: z.number().int().min(1),
  /** The quota of a build directory whose project names none. */
  buildDirectoryQuotaGb: z.number().int().min(1).optional(),
});
export type NodeDiskGuard = z.infer<typeof NodeDiskGuardSchema>;

export async function readNodeDiskGuard(
  policyDirectory: string,
): Promise<NodeDiskGuard | null> {
  const file = path.join(policyDirectory, NODE_DISK_GUARD_FILE);
  const raw = await orNullWhenAbsent(() => readFile(file, 'utf8'));
  if (raw === null) return null;
  const parsed = NodeDiskGuardSchema.safeParse(JSON.parse(raw));
  if (!parsed.success)
    throw new Error(
      `disk-guard-unreadable: ${file} is not a node-disk-guard/v1 document: ${issuesOf(parsed.error)}`,
    );
  return parsed.data;
}

const RelativeDirectorySchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      !value.split('/').some((part) => part === '..' || part === '.' || part === ''),
    'a build directory is a path inside the project, without "." or ".." parts',
  );

/**
 * The directories a project's builds fill and never empty by themselves.
 *
 * Measured on one machine: five such directories of three projects held 123 GiB of a disk with
 * 30 GiB free, none had a limit, and they were emptied by hand. The project names them, because
 * only the project knows which directory is a cache it can lose and which is its source.
 */
export const ProjectBuildDirectoriesSchema = z.strictObject({
  schema: z.literal('devkit-build-directories/v1'),
  directories: z
    .array(
      z.strictObject({
        /** Inside the project; a link there may lead to a directory below a user cache root. */
        path: RelativeDirectorySchema,
        quotaGb: z.number().int().min(1).optional(),
      }),
    )
    .min(1),
});
export type ProjectBuildDirectories = z.infer<typeof ProjectBuildDirectoriesSchema>;

/** The nearest directory at or above `from` that declares build directories, with what it declares. */
export async function projectBuildDirectoriesOf(
  from: string,
): Promise<{ root: string; declared: ProjectBuildDirectories } | null> {
  let current = path.resolve(from);
  for (;;) {
    const file = path.join(current, PROJECT_BUILD_DIRECTORIES_FILE);
    const raw = await orNullWhenAbsent(() => readFile(file, 'utf8'));
    if (raw !== null) {
      const parsed = ProjectBuildDirectoriesSchema.safeParse(JSON.parse(raw));
      if (!parsed.success)
        throw new Error(
          `build-directories-unreadable: ${file} is not a devkit-build-directories/v1 document: ${issuesOf(parsed.error)}`,
        );
      return { root: current, declared: parsed.data };
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** What the node knows of one project's build directories: where they are and how large they last were. */
const NodeBuildDirectoriesSchema = z.strictObject({
  schema: z.literal('node-build-directories/v1'),
  project: z.string().min(1),
  root: z.string().startsWith('/'),
  directories: z.array(
    z.strictObject({
      path: z.string().startsWith('/'),
      quotaBytes: z.number().int().positive(),
      /** `null` until a run of the project has measured it. */
      sizeBytes: z.number().int().nonnegative().nullable(),
      measuredAt: z.string().nullable(),
    }),
  ),
});
export type NodeBuildDirectories = z.infer<typeof NodeBuildDirectoriesSchema>;

function registryFile(stateRoot: string, root: string): string {
  return path.join(
    stateRoot,
    'build-directories',
    `${sha256Hex(root).slice(0, 16)}.json`,
  );
}

async function writeRegistry(
  stateRoot: string,
  record: NodeBuildDirectories,
): Promise<void> {
  const file = registryFile(stateRoot, record.root);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(
    file,
    `${JSON.stringify(NodeBuildDirectoriesSchema.parse(record), null, 2)}\n`,
    { mode: 0o644 },
  );
}

/** Every project checkout still on this node that declared build directories in a run. */
export async function readNodeBuildDirectories(
  stateRoot: string,
): Promise<NodeBuildDirectories[]> {
  const directory = path.join(stateRoot, 'build-directories');
  const names = (await orNullWhenAbsent(() => readdir(directory))) ?? [];
  const found: NodeBuildDirectories[] = [];
  for (const name of names.filter((each) => each.endsWith('.json')).sort()) {
    const raw = await orNullWhenAbsent(() =>
      readFile(path.join(directory, name), 'utf8'),
    );
    if (raw === null) continue;
    const record = NodeBuildDirectoriesSchema.parse(JSON.parse(raw));
    /* A checkout that was removed holds nothing: its record goes with it. */
    if ((await orNullWhenAbsent(() => lstat(record.root))) === null)
      await rm(path.join(directory, name), { force: true });
    else found.push(record);
  }
  return found;
}

export interface DiskGuardDeps {
  /** Free bytes on the filesystem holding `directory`. */
  freeBytes?: (directory: string) => Promise<number>;
  /** Kibibytes each path holds, by `du`. */
  measure?: (paths: readonly string[]) => Promise<Map<string, number>>;
  /** Most recent write age of one build-directory entry, across its subtree. */
  entryWriteAge?: (
    entry: string,
    options?: EntryWriteAgeOptions,
  ) => Promise<EntryWriteAge>;
  /** Monotonic clock in milliseconds for bounding age scans; defaults to `performance.now`. */
  clock?: () => number;
  now?: () => Date;
  /** Where a build directory outside its project may live; the user's cache roots by default. */
  cacheRoots?: readonly string[];
}

async function freeBytesOf(directory: string): Promise<number> {
  const capacity = await statfs(directory, { bigint: true });
  return Number(capacity.bavail * capacity.bsize);
}

/** `du -sk` of each path; a path that left meanwhile is absent from the answer. */
async function measureWithDu(paths: readonly string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (let index = 0; index < paths.length; index += 200) {
    const result = await runFiniteCommand({
      argv: ['du', '-sk', '--', ...paths.slice(index, index + 200)],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4 * 1024 * 1024 } },
      timeoutMs: MEASURE_TIMEOUT_MS,
    });
    /* `du` exits 1 for an entry it could not read and still prints the others. */
    for (const line of commandText(result, 'stdout', {
      trim: false,
      invalid: 'replace',
    }).split('\n')) {
      const match = /^(\d+)\t(.+)$/u.exec(line);
      if (match?.[1] && match[2]) sizes.set(match[2], Number(match[1]));
    }
  }
  return sizes;
}

const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`;

function formatNamedEntries(names: readonly string[]): string {
  if (names.length <= NAMED_QUOTA_ENTRIES) return names.join(', ');
  const shown = names.slice(0, NAMED_QUOTA_ENTRIES).join(', ');
  return `${shown}, +${names.length - NAMED_QUOTA_ENTRIES} more`;
}

/**
 * Trim one over-quota build directory by removing entries whose subtrees were written longest ago.
 *
 * Fails closed for the directory if any entry scan exceeds the time budget (never evicts measured
 * fresh entries when older large entries went unscanned), skips unreadable entries without deleting
 * them, subtracts concurrently vanished entries from the running size, and names removed entries.
 */
async function trimBuildDirectory(input: {
  directory: string;
  entries: readonly { name: string; entry: string }[];
  sizes: ReadonlyMap<string, number>;
  sizeBytes: number;
  quotaBytes: number;
  report: (line: string) => void;
  entryWriteAge: (
    entry: string,
    options?: EntryWriteAgeOptions,
  ) => Promise<EntryWriteAge>;
  clock: () => number;
}): Promise<number> {
  const before = input.sizeBytes;
  let sizeBytes = input.sizeBytes;
  const deadlineMs = input.clock() + MEASURE_TIMEOUT_MS;
  const byAge: { entry: string; name: string; writtenMs: number }[] = [];
  const unreadable: string[] = [];

  for (const { name, entry } of input.entries) {
    const entryKib = input.sizes.get(entry);
    if (entryKib === undefined || entryKib <= 0) continue;
    const age = await input.entryWriteAge(entry, { deadlineMs, clock: input.clock });
    if (age.status === 'budget-exceeded') {
      const remaining = Math.max(0, sizeBytes);
      input.report(
        `→ build directory ${input.directory} holds ${gib(remaining)} of ${gib(input.quotaBytes)}; left as it is, scanning entry ages exceeded its time budget`,
      );
      return remaining;
    }
    if (age.status === 'absent') {
      sizeBytes -= entryKib * 1024;
      if (sizeBytes <= input.quotaBytes) return Math.max(0, sizeBytes);
      continue;
    }
    if (age.status === 'unreadable') {
      unreadable.push(name);
      continue;
    }
    byAge.push({ entry, name, writtenMs: age.writtenMs });
  }

  byAge.sort(
    (left, right) =>
      left.writtenMs - right.writtenMs || left.name.localeCompare(right.name),
  );
  unreadable.sort((left, right) => left.localeCompare(right));

  const removed: string[] = [];
  for (const { entry, name } of byAge) {
    if (sizeBytes <= input.quotaBytes) break;
    await rm(entry, { recursive: true, force: true });
    sizeBytes -= (input.sizes.get(entry) ?? 0) * 1024;
    removed.push(name);
  }

  const remaining = Math.max(0, sizeBytes);
  if (removed.length > 0) {
    const unreadNote =
      unreadable.length > 0
        ? `, left ${unreadable.length} unreadable entr${unreadable.length === 1 ? 'y' : 'ies'} untouched (${formatNamedEntries(unreadable)})`
        : '';
    input.report(
      `→ build directory ${input.directory} held ${gib(before)} of ${gib(input.quotaBytes)}: removed its ${removed.length} oldest entr${removed.length === 1 ? 'y' : 'ies'} (${formatNamedEntries(removed)})${unreadNote}, ${gib(remaining)} left`,
    );
  } else if (remaining > input.quotaBytes) {
    const reason =
      unreadable.length > 0
        ? `${unreadable.length} entr${unreadable.length === 1 ? 'y' : 'ies'} could not be read (${formatNamedEntries(unreadable)})`
        : 'no entries could be aged for removal';
    input.report(
      `→ build directory ${input.directory} holds ${gib(remaining)} of ${gib(input.quotaBytes)}; left as it is, ${reason}`,
    );
  }
  return remaining;
}

/**
 * The refusal of a heavy run on a disk fuller than the node allows, or `null`.
 *
 * It names the threshold, the free space and the largest build directories the node knows by
 * project, which is the answer to «what do I delete»: the reading that prompted this was a 2 TB
 * disk with 30 GiB free and nobody able to say which project held it.
 */
export async function diskGuardRefusal(
  input: { policyDirectory: string; stateRoot: string; directory: string },
  deps: DiskGuardDeps = {},
): Promise<string | null> {
  const guard = await readNodeDiskGuard(input.policyDirectory);
  if (guard === null) return null;
  const free = await (deps.freeBytes ?? freeBytesOf)(input.directory);
  if (free >= guard.minFreeGb * GIB) return null;
  const known = (await readNodeBuildDirectories(input.stateRoot))
    .flatMap((project) =>
      project.directories.map((directory) => ({
        project: project.project,
        ...directory,
      })),
    )
    .sort((left, right) => (right.sizeBytes ?? -1) - (left.sizeBytes ?? -1))
    .slice(0, NAMED_DIRECTORIES)
    .map(
      (entry) =>
        `${entry.project} ${entry.path} ${entry.sizeBytes === null ? 'not measured yet' : `${gib(entry.sizeBytes)} at ${entry.measuredAt}`}`,
    );
  return `run-disk-guard-refused: ${gib(free)} free on the filesystem of ${input.directory}, and this node starts a heavy run with ${guard.minFreeGb} GiB or more (${path.join(input.policyDirectory, NODE_DISK_GUARD_FILE)}). ${
    known.length === 0
      ? `No project on this node has declared build directories (${PROJECT_BUILD_DIRECTORIES_FILE}).`
      : `Build directories by project, largest first: ${known.join('; ')}.`
  }`;
}

/**
 * Measure the build directories a project declares and bring each back under its quota.
 *
 * Called by the run that just finished, while it still holds its place. What goes is whole entries
 * of the directory, the one written longest ago first, until the directory fits: an entry is the
 * unit a build tool keeps apart (a configuration, a target, a derived-data folder), and half of one
 * is worse than none. When another run of the same project holds a place (`busy`), nothing is
 * removed: its build is writing there. Each directory's size goes to the node's record, which is
 * what the refusal of a full disk reads.
 */
export async function enforceBuildDirectoryQuotas(
  input: {
    stateRoot: string;
    policyDirectory: string;
    project: string;
    root: string;
    declared: ProjectBuildDirectories;
    /** Another run of this project holds a place now. */
    busy: boolean;
    report: (line: string) => void;
  },
  deps: DiskGuardDeps = {},
): Promise<void> {
  const guard = await readNodeDiskGuard(input.policyDirectory);
  const measure = deps.measure ?? measureWithDu;
  const entryWriteAge = deps.entryWriteAge ?? latestEntryWriteAge;
  const clock = deps.clock ?? (() => performance.now());
  const measuredAt = (deps.now ?? (() => new Date()))().toISOString();
  const directories: NodeBuildDirectories['directories'] = [];
  const cacheRoots = deps.cacheRoots ?? userCacheRoots();
  for (const declared of input.declared.directories) {
    const target = await resolveBuildDirectory({
      root: input.root,
      declared: declared.path,
      cacheRoots,
    });
    if (target.status === 'refused') {
      input.report(`→ ${target.reason}`);
      continue;
    }
    const directory = target.path;
    const quotaBytes =
      (declared.quotaGb ??
        guard?.buildDirectoryQuotaGb ??
        DEFAULT_BUILD_DIRECTORY_QUOTA_GB) * GIB;
    const names = await orNullWhenAbsent(() => readdir(directory));
    if (names === null) {
      directories.push({ path: directory, quotaBytes, sizeBytes: 0, measuredAt });
      continue;
    }
    const namedEntries = [...names]
      .sort((left, right) => left.localeCompare(right))
      .map((name) => ({
        name,
        entry: path.join(directory, name),
      }));
    const sizes = await measure(namedEntries.map((item) => item.entry));
    let sizeBytes = [...sizes.values()].reduce((sum, kib) => sum + kib * 1024, 0);
    if (sizeBytes > quotaBytes && input.busy)
      input.report(
        `→ build directory ${directory} holds ${gib(sizeBytes)} of ${gib(quotaBytes)}; left as it is, another run of ${input.project} holds a place`,
      );
    else if (sizeBytes > quotaBytes) {
      sizeBytes = await trimBuildDirectory({
        directory,
        entries: namedEntries,
        sizes,
        sizeBytes,
        quotaBytes,
        report: input.report,
        entryWriteAge,
        clock,
      });
    }
    directories.push({
      path: directory,
      quotaBytes,
      sizeBytes: Math.max(0, sizeBytes),
      measuredAt,
    });
  }
  await writeRegistry(input.stateRoot, {
    schema: 'node-build-directories/v1',
    project: input.project,
    root: input.root,
    directories,
  });
}

function issuesOf(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
    .join('; ');
}

/** The disk questions one run asks: before it takes its place, and after its work. */
export interface RunDiskGuard {
  /** The refusal of a full disk, or `null`. */
  refusal(): Promise<string | null>;
  /** Bring the project's build directories under their quotas; `busy` when another run of it holds a place. */
  afterRun(report: (line: string) => void): Promise<void>;
}

/**
 * The disk guard of a run started in `directory`, on a node whose run policy lives in
 * `policyDirectory`. A node without `disk-guard.json` refuses nothing; a project without a
 * declaration has nothing to measure.
 */
export function runDiskGuard(
  input: {
    policyDirectory: string;
    stateRoot: string;
    directory: string;
    project: string | null;
    /** Whether another run of this project holds a place now. */
    busy: (project: string) => Promise<boolean>;
  },
  deps: DiskGuardDeps = {},
): RunDiskGuard {
  return {
    refusal: () => diskGuardRefusal(input, deps),
    async afterRun(report) {
      const found = await projectBuildDirectoriesOf(input.directory);
      if (found === null) return;
      const project = input.project ?? path.basename(found.root);
      await enforceBuildDirectoryQuotas(
        {
          stateRoot: input.stateRoot,
          policyDirectory: input.policyDirectory,
          project,
          root: found.root,
          declared: found.declared,
          busy: await input.busy(project),
          report,
        },
        deps,
      );
    },
  };
}
