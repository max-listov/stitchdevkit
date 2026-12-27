import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { requireExitZero, runFiniteCommand } from '../packages/sdk/src/command.ts';
import { machineFolders, runFolder } from '../packages/sdk/src/devkit-folders.ts';
import { mkdirExactMode } from '../packages/sdk/src/exact-mode-directory.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { buildOnceUnderHold, publishByRename } from '../packages/sdk/src/process-hold.ts';
import { Sha256HexSchema } from '../packages/sdk/src/wire-primitives.ts';
import { GATE_SCRATCH_ENVIRONMENT } from './gate-scratch-environment.ts';

/**
 * The one Go toolchain this repository builds and checks the traffic switch with.
 *
 * The version and the digest of each official archive are declared here and nowhere else: the
 * node gate, the test fixture, the clean runner and the release assets all take the compiler
 * through `ensureGoToolchain`, so a change of compiler is one edit, proved by every one of them.
 * The digests are the ones go.dev publishes for these archives.
 *
 * A compiler is executed only from a directory no other account can write: the cache root belongs
 * to the caller, or to root, below a chain of directories other accounts can rewrite nothing in,
 * and each published toolchain carries the digest of the archive it was unpacked from. Root builds
 * the signed release binaries with it, so a compiler someone else placed is refused by name before
 * anything runs it.
 *
 * A machine keeps one copy. Root's cache is the machine's (`/var/cache/stitchdevkit/go-toolchain`,
 * mode 755): every account may read it and none but root may write it, so an account without root
 * runs the compiler root published there and keeps a private cache of its own only while root has
 * published none. The node gate asks for the toolchain as root before it hands its stages to the
 * gate account, so the account finds it there.
 */
type GoHostPlatform = 'linux-amd64' | 'linux-arm64' | 'darwin-amd64' | 'darwin-arm64';

export const GO_TOOLCHAIN: {
  readonly version: string;
  readonly archives: Readonly<Record<GoHostPlatform, string>>;
} = {
  version: '1.27.4',
  archives: {
    'linux-amd64': '7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840',
    'linux-arm64': '3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92',
    'darwin-amd64': '2b799377704ef12db39bd254995d5c348c9cc8d86562ca817724390e56c38f43',
    'darwin-arm64': '91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4',
  },
};

/** Where an operator may keep the cache across runs; it is still named by content inside. */
export const GO_TOOLCHAIN_CACHE_ENVIRONMENT = 'DEVKIT_GO_TOOLCHAIN_CACHE';
const DOWNLOAD_BASE = 'https://go.dev/dl/';
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** A holder that downloads and unpacks past this is taken for stuck. */
const HOLD_LIMIT_MS = 15 * 60_000;

type GoToolchainRefusalCode =
  | 'go-toolchain-digest-mismatch'
  | 'go-toolchain-unavailable'
  | 'go-toolchain-platform-unsupported'
  | 'go-toolchain-cache-unsafe'
  | 'go-toolchain-cache-unreadable';

/** A refusal to provide the compiler, with what the operator does about it. */
export class GoToolchainRefusal extends Error {
  readonly code: GoToolchainRefusalCode;
  readonly action: string;
  constructor(code: GoToolchainRefusalCode, message: string, action: string) {
    super(`${code}: ${message}. ${action}`);
    this.code = code;
    this.action = action;
  }
}

const isDeclaredPlatform = (name: string): name is GoHostPlatform =>
  Object.hasOwn(GO_TOOLCHAIN.archives, name);

/** The platform of the machine this runs on, in Go's names. */
export function goHostPlatform(
  platform: string = process.platform,
  arch: string = process.arch,
): GoHostPlatform {
  const goArch = arch === 'x64' ? 'amd64' : arch;
  const name = `${platform}-${goArch}`;
  if (isDeclaredPlatform(name)) return name;
  throw new GoToolchainRefusal(
    'go-toolchain-platform-unsupported',
    `no Go ${GO_TOOLCHAIN.version} archive is declared for ${name}`,
    'Declare its official sha256 in scripts/go-toolchain.ts, or build on a declared platform',
  );
}

/**
 * Where an account keeps the toolchain between runs: root in the machine's cache directory, any
 * other account in its own (`XDG_CACHE_HOME`, else `~/.cache`). Never the system temporary
 * directory: `systemd-tmpfiles` removes what nobody read there for days, a toolchain loses the
 * files a build does not open (`bin/gofmt`, most of `src`), and the entry is broken under a marker
 * that still names it.
 */
export function persistentGoToolchainCache(
  uid: number,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  return uid === 0 ? machineFolders().cache : runFolder('cache', environment);
}

/** The name of an account's cache directory: root's is the machine's, any other is per uid. */
const cacheDirectoryName = (uid: number): string =>
  uid === 0 ? 'go-toolchain' : `go-toolchain-${uid}`;

/** The machine's copy: root's persistent cache, which every account reads before its own. */
export const MACHINE_GO_TOOLCHAIN_CACHE = path.join(
  persistentGoToolchainCache(0, {}),
  cacheDirectoryName(0),
);

/** The caller's cache: the gate run's scratch inside a gate, else the account's persistent cache. */
function goToolchainCacheRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  const uid = callerUid();
  const explicit = environment[GO_TOOLCHAIN_CACHE_ENVIRONMENT];
  if (explicit) return path.join(explicit, cacheDirectoryName(uid));
  const scratch = environment[GATE_SCRATCH_ENVIRONMENT];
  return path.join(
    scratch || persistentGoToolchainCache(uid, environment),
    cacheDirectoryName(uid),
  );
}

export interface GoToolchain {
  readonly version: string;
  /** The caller's own verified cache root, as its real path: its Go builds keep their objects here. */
  readonly cacheRoot: string;
  /** Where the compiler lives: below `cacheRoot`, or in the machine's copy that root published. */
  readonly goroot: string;
  readonly go: string;
  readonly gofmt: string;
}

/** What a published toolchain says about itself: the archive it was unpacked from. */
const MARKER_FILE = '.devkit-go-toolchain.json';
const MarkerSchema = z.strictObject({
  schema: z.literal('devkit-go-toolchain/v1'),
  version: z.string(),
  platform: z.string(),
  archiveSha256: Sha256HexSchema,
});

/** The only account whose files this process executes. */
const callerUid = (): number => process.getuid?.() ?? 0;
const modeText = (mode: number): string => (mode & 0o7777).toString(8);

function unsafe(file: string, why: string): GoToolchainRefusal {
  return new GoToolchainRefusal(
    'go-toolchain-cache-unsafe',
    `${file} ${why}, so a compiler there could be another account's`,
    `Nothing was executed. Remove ${file}, or set ${GO_TOOLCHAIN_CACHE_ENVIRONMENT} to a directory only uid ${callerUid()} can write`,
  );
}

async function lstatOrNull(file: string) {
  // tolerates: a path that is not there yet, which is the answer.
  return await lstat(file).catch(() => null);
}

/**
 * Refuses a chain of directories another account could rewrite. From `/` down each one belongs to
 * root or to the caller, and one that others may write is sticky (the system's `/tmp`), where they
 * can neither rename nor remove an entry that is not theirs. Returns the real path, which is the
 * one used from then on, so a symbolic link judged here cannot be pointed elsewhere later.
 */
async function trustedDirectory(directory: string): Promise<string> {
  const real = await realpath(directory);
  let current = path.parse(real).root;
  for (const part of [
    '',
    ...real.slice(current.length).split(path.sep).filter(Boolean),
  ]) {
    current = path.join(current, part);
    const info = await lstat(current);
    if (info.uid !== 0 && info.uid !== callerUid())
      throw unsafe(current, `belongs to uid ${info.uid}`);
    if ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
      throw unsafe(
        current,
        `is writable by other accounts (mode ${modeText(info.mode)})`,
      );
  }
  return real;
}

/**
 * A directory private to the caller: created with mode 700 when absent, and otherwise refused
 * unless it is the caller's with mode 700, below a trusted chain. Returns its real path.
 */
export async function privateDirectory(directory: string): Promise<string> {
  return await ownedDirectory(directory, 0o700);
}

/**
 * The cache root of the caller's toolchains: root's is the machine's, which every account reads
 * (mode 755) and only root writes; any other account's is private (mode 700).
 */
async function toolchainCacheDirectory(directory: string): Promise<string> {
  return await ownedDirectory(directory, callerUid() === 0 ? 0o755 : 0o700);
}

/** A directory of the caller with exactly `mode`, made when absent, below a trusted chain. */
async function ownedDirectory(directory: string, mode: 0o700 | 0o755): Promise<string> {
  const parent = path.dirname(path.resolve(directory));
  /* The levels made here take the cache's mode, not the umask's: a machine copy below a parent
     made 700 is one no other account can reach, and would be passed over for a private copy. */
  await mkdirExactMode(parent, { mode, recursive: true });
  const root = path.join(await trustedDirectory(parent), path.basename(directory));
  /*
   * Made only where nothing is, with its exact mode whatever the umask, and judged by lstat:
   * mkdir with `recursive` fails on a symbolic link with EEXIST instead of naming it. Two builds
   * of one run may make it at the same moment.
   */
  if ((await lstatOrNull(root)) === null)
    await mkdirExactMode(root, { mode, recursive: false }).catch((error: unknown) => {
      // tolerates: EEXIST from a concurrent build of this run; the lstat below judges what is there.
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST'))
        throw error;
    });
  const info = await lstat(root);
  if (info.isSymbolicLink()) throw unsafe(root, 'is a symbolic link, not a directory');
  if (!info.isDirectory()) throw unsafe(root, 'is not a directory');
  if (info.uid !== callerUid()) throw unsafe(root, `belongs to uid ${info.uid}`);
  if ((info.mode & 0o777) !== mode)
    throw unsafe(root, `has mode ${modeText(info.mode)}, not ${modeText(mode)}`);
  return root;
}

/**
 * Whether `target` holds the toolchain unpacked from the archive with `sha256`: absent is
 * `absent`; present, the path from `target` to `bin/go` and `bin/gofmt` belongs to `owner` (the
 * caller, or root for the machine's copy) and is writable by it alone, and the marker names that
 * archive, or it is refused. An entry this cache
 * published (its marker names the archive) that has lost one of those files is `incomplete`, to be
 * unpacked again under the hold rather than refused: something removed a file of the caller's own
 * private cache, and nothing another account wrote is run from it.
 *
 * The marker is a claim the caller wrote when it unpacked the archive it had hashed, not a digest
 * of what is on disk now: the unpacked bytes are not hashed again, and the files below `bin`
 * (`pkg/tool/<platform>/compile` and the rest) are not walked. What keeps another account from
 * them is the cache root, which `ownedDirectory` holds to its owner and its mode at every call;
 * the owner itself can rewrite its own cache, and no check here could stop it.
 */
async function publishedToolchain(
  target: string,
  toolchain: Pick<GoToolchain, 'version' | 'goroot' | 'go' | 'gofmt'>,
  sha256: string,
  owner: number = callerUid(),
): Promise<'absent' | 'incomplete' | 'published'> {
  if ((await lstatOrNull(target)) === null) return 'absent';
  const marker = path.join(target, MARKER_FILE);
  const bin = path.dirname(toolchain.go);
  let incomplete = false;
  for (const file of [
    target,
    marker,
    toolchain.goroot,
    bin,
    toolchain.go,
    toolchain.gofmt,
  ]) {
    const info = await lstatOrNull(file);
    if (info === null) {
      if (file === target || file === marker)
        throw unsafe(file, 'is missing from a published toolchain');
      incomplete = true;
      continue;
    }
    if (info.isSymbolicLink()) throw unsafe(file, 'is a symbolic link');
    if (info.uid !== owner) throw unsafe(file, `belongs to uid ${info.uid}`);
    if ((info.mode & 0o022) !== 0)
      throw unsafe(file, `is writable by other accounts (mode ${modeText(info.mode)})`);
  }
  let recorded: z.infer<typeof MarkerSchema>;
  try {
    recorded = MarkerSchema.parse(JSON.parse(await readFile(marker, 'utf8')));
  } catch {
    throw unsafe(marker, 'is not a toolchain marker');
  }
  if (recorded.archiveSha256 !== sha256 || recorded.version !== toolchain.version)
    throw unsafe(
      marker,
      `names Go ${recorded.version} from archive ${recorded.archiveSha256}, not ${toolchain.version} from ${sha256}`,
    );
  return incomplete ? 'incomplete' : 'published';
}

/** The paths of a toolchain entry: its Go root and the two programs a published entry must hold. */
function toolchainPaths(target: string): Omit<GoToolchain, 'cacheRoot'> {
  const goroot = path.join(target, 'go');
  return {
    version: GO_TOOLCHAIN.version,
    goroot,
    go: path.join(goroot, 'bin', 'go'),
    gofmt: path.join(goroot, 'bin', 'gofmt'),
  };
}

/**
 * The toolchain root published in the machine's copy, for an account without root, or `null` when
 * root has published none there (or none this account can read). The copy is judged as the
 * caller's own cache is: a trusted chain, a root that root alone may write, and an entry whose
 * files are root's and whose marker names the declared archive. A copy that fails any of these is
 * refused by name, not passed over: someone placed it.
 */
async function machineToolchain(
  machineRoot: string,
  entry: string,
  sha256: string,
): Promise<Omit<GoToolchain, 'cacheRoot'> | null> {
  try {
    await lstat(machineRoot);
  } catch (error) {
    if (isMissing(error)) return null;
    throw new GoToolchainRefusal(
      'go-toolchain-cache-unreadable',
      `${machineRoot} cannot be read by uid ${callerUid()} (${error instanceof Error && 'code' in error ? String(error.code) : String(error)}), so the machine's toolchain is out of reach and a private copy would duplicate it`,
      `Give the directories above ${machineRoot} mode 755, or set ${GO_TOOLCHAIN_CACHE_ENVIRONMENT} to a directory of this account`,
    );
  }
  const real = await trustedDirectory(machineRoot);
  const info = await lstat(real);
  if (info.uid !== 0) throw unsafe(real, `belongs to uid ${info.uid}, not root`);
  const paths = toolchainPaths(path.join(real, entry));
  return (await publishedToolchain(path.join(real, entry), paths, sha256, 0)) ===
    'published'
    ? paths
    : null;
}

/**
 * Download one archive into `file`, hashing what arrives, and refuse it unless the digest is the
 * declared one. Progress is a line on stderr at every tenth of the archive.
 */
async function download(url: string, file: string, expected: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (error) {
    throw new GoToolchainRefusal(
      'go-toolchain-unavailable',
      `${url} could not be fetched (${error instanceof Error ? error.message : String(error)}) and no verified copy is cached`,
      `Connect the machine to ${new URL(url).origin}, or set ${GO_TOOLCHAIN_CACHE_ENVIRONMENT} to a directory holding a verified toolchain`,
    );
  }
  if (!response.ok || response.body === null)
    throw new GoToolchainRefusal(
      'go-toolchain-unavailable',
      `${url} answered ${response.status} and no verified copy is cached`,
      `Check that Go ${GO_TOOLCHAIN.version} is still served there, or set ${GO_TOOLCHAIN_CACHE_ENVIRONMENT} to a directory holding a verified toolchain`,
    );
  const total = Number(response.headers.get('content-length') ?? 0);
  const hash = createHash('sha256');
  const sink = createWriteStream(file, { mode: 0o644 });
  let received = 0;
  let reported = 0;
  for await (const chunk of response.body) {
    hash.update(chunk);
    received += chunk.byteLength;
    if (!sink.write(chunk)) await new Promise((resolve) => sink.once('drain', resolve));
    const tenth = total > 0 ? Math.floor((received * 10) / total) : 0;
    if (tenth > reported) {
      reported = tenth;
      console.error(`go toolchain: ${path.basename(url)} ${tenth * 10}%`);
    }
  }
  await new Promise<void>((resolve, reject) =>
    sink.end((error?: Error | null) => (error ? reject(error) : resolve())),
  );
  const actual = hash.digest('hex');
  if (actual !== expected)
    throw new GoToolchainRefusal(
      'go-toolchain-digest-mismatch',
      `${url} has sha256 ${actual}, and scripts/go-toolchain.ts declares ${expected}`,
      'Nothing was installed. Find out what served the archive; change the declared digest only to the one go.dev publishes',
    );
}

/**
 * The declared Go toolchain, downloaded once per cache and verified before anything reads it.
 *
 * The cache entry is named by the archive's digest, so an entry is the declared bytes or is never
 * looked at; the first process to miss it downloads, checks and unpacks into a private directory
 * and publishes that by one rename under a hold, and the others wait for it.
 */
export async function ensureGoToolchain(
  input: {
    cacheRoot?: string;
    /**
     * The machine's copy an account without root reads before its own cache; `null` reads none.
     * Root's own cache is this copy, so root never reads it as another's.
     */
    machineCacheRoot?: string | null;
    platform?: GoHostPlatform;
    /** The origin the archive comes from; go.dev unless a test serves its own. */
    downloadBase?: string;
    /** The digest an archive must have; the declared one unless a test proves the refusal. */
    expectedSha256?: string;
  } = {},
): Promise<GoToolchain> {
  const platform = input.platform ?? goHostPlatform();
  const expected = input.expectedSha256 ?? GO_TOOLCHAIN.archives[platform];
  const entry = `go${GO_TOOLCHAIN.version}-${platform}-${expected}`;
  const cacheRoot = await toolchainCacheDirectory(
    input.cacheRoot ?? goToolchainCacheRoot(),
  );
  if (callerUid() !== 0 && input.machineCacheRoot !== null) {
    const machine = await machineToolchain(
      input.machineCacheRoot ?? MACHINE_GO_TOOLCHAIN_CACHE,
      entry,
      expected,
    );
    if (machine !== null) return { ...machine, cacheRoot };
  }
  const target = path.join(cacheRoot, entry);
  const toolchain: GoToolchain = { ...toolchainPaths(target), cacheRoot };
  await buildOnceUnderHold({
    hold: `${target}.hold`,
    reuse: async () =>
      (await publishedToolchain(target, toolchain, expected)) === 'published',
    build: async () => {
      /*
       * One scratch per entry, under the hold: only the holder builds, so what is there is what a
       * holder killed mid-download left (a partial archive of tens of megabytes), and goes first.
       */
      const scratch = `${target}.partial`;
      await rm(scratch, { recursive: true, force: true });
      await mkdir(scratch, { mode: 0o700 });
      try {
        const archive = path.join(scratch, 'go.tar.gz');
        const name = `go${GO_TOOLCHAIN.version}.${platform}.tar.gz`;
        await download(
          new URL(name, input.downloadBase ?? DOWNLOAD_BASE).href,
          archive,
          expected,
        );
        const unpacked = path.join(scratch, 'tree');
        /* What the cache root lets in reads the entry: in the machine copy, every account. */
        await mkdirExactMode(unpacked, { mode: 0o755, recursive: false });
        const extracted = await runFiniteCommand({
          argv: ['tar', '--no-same-owner', '-xzf', archive, '-C', unpacked],
          cwd: scratch,
          environment: 'ambient',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 1024 * 1024 } },
          timeoutMs: 5 * 60_000,
        });
        requireExitZero(extracted, `unpack ${name}`);
        const marker: z.infer<typeof MarkerSchema> = {
          schema: 'devkit-go-toolchain/v1',
          version: GO_TOOLCHAIN.version,
          platform,
          archiveSha256: expected,
        };
        await writeFileAtomic(
          path.join(unpacked, MARKER_FILE),
          `${JSON.stringify(marker)}\n`,
          {
            mode: 0o644,
          },
        );
        /* An entry that lost files is taken away under the hold before the new one goes in. */
        await rm(target, { recursive: true, force: true });
        await publishByRename(unpacked, target);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
    holdLimitMs: HOLD_LIMIT_MS,
    expired: (holder) =>
      new Error(
        `go-toolchain-hold-expired: ${target}.hold is held by ${holder ?? 'a process that named no pid'} and the toolchain was never published`,
      ),
  });
  /* Judged again at every use, as `publishedToolchain` says: the marker, the owners and the modes. */
  if ((await publishedToolchain(target, toolchain, expected)) !== 'published')
    throw unsafe(target, 'was not published');
  return toolchain;
}

if (import.meta.main) {
  const toolchain = await ensureGoToolchain();
  console.log(toolchain.goroot);
}
