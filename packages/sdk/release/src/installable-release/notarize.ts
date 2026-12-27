import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  CODESIGN_PATH,
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
  type NotaryCredentials,
  notarizeMacosApp,
} from 'stitchkit/service-host/macos';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { InstallableReleaseError } from './error.ts';
import { publisherFile, readNotaryCredentials } from './release-secrets.ts';

const TAR_ARCHIVE = /\.(?:tar\.gz|tgz)$/;
const UNSAFE_ARCHIVE_ENTRY = /^\/|(?:^|\/)\.\.(?:\/|$)/;
const TAR_TIMEOUT_MS = 60_000;
const TAR_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Upper bound on architectures in a universal Mach-O fat header; distinguishes from Java `.class` (`0xcafebabe`). */
const MAX_FAT_ARCHES = 32;
/** Default ceiling for waiting on Apple CloudKit ticket propagation for standalone Mach-O binaries. */
const DEFAULT_CLOUDKIT_MAX_WAIT_MS = 360_000;
const DEFAULT_CLOUDKIT_INITIAL_DELAY_MS = 15_000;
const DEFAULT_CLOUDKIT_MAX_DELAY_MS = 30_000;
/**
 * `codesign --check-notarization -R=notarized` exits 3 with this diagnostic while Apple's CloudKit
 * CDN is still propagating a freshly accepted ticket for an unstapled standalone Mach-O binary.
 */
const CLOUDKIT_TICKET_PENDING = /test-requirement:\s*code failed to satisfy/i;
/** Containers that carry stapled tickets locally and never wait on CloudKit propagation. */
const STAPLED_CONTAINER = /\.(?:app|dmg|pkg)$/i;

export interface NotarizationCheckOptions {
  /** Progress line callback for visible Apple CloudKit propagation waits. */
  readonly say?: (line: string) => void;
  /** Maximum time in ms to retry standalone Mach-O CloudKit propagation (defaults to 360,000 ms). Set `0` to disable retries. */
  readonly maxWaitMs?: number;
  /** Initial retry delay in ms (defaults to 15,000 ms). */
  readonly initialDelayMs?: number;
  /** Maximum retry delay in ms (defaults to 30,000 ms). */
  readonly maxDelayMs?: number;
  /** Clock function for retry budgeting; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Sleep function between retries; defaults to `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca, // FAT_CIGAM_64
]);

async function isMachOBinary(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await handle.read(header, 0, 8, 0);
    if (bytesRead < 4) return false;
    const magic = header.readUInt32BE(0);
    if (MACHO_MAGICS.has(magic)) return true;
    if (bytesRead < 8) return false;
    if (magic === 0xcafebabe) {
      const arches = header.readUInt32BE(4);
      return arches >= 1 && arches <= MAX_FAT_ARCHES;
    }
    if (magic === 0xbebafeca) {
      const arches = header.readUInt32LE(4);
      return arches >= 1 && arches <= MAX_FAT_ARCHES;
    }
    return false;
  } finally {
    await handle.close();
  }
}

async function collectMacosTargets(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.app')) found.push(full);
        else await walk(full);
      } else if (entry.isFile() && (await isMachOBinary(full))) {
        found.push(full);
      }
    }
  };
  await walk(root);
  return found.sort((a, b) => a.localeCompare(b));
}

async function verifyNotarizedFile(
  file: string,
  label: string,
  runner: MacosCommandRunner,
  options: NotarizationCheckOptions = {},
): Promise<void> {
  const maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_CLOUDKIT_MAX_WAIT_MS);
  const initialDelayMs = Math.max(
    1,
    options.initialDelayMs ?? DEFAULT_CLOUDKIT_INITIAL_DELAY_MS,
  );
  const maxDelayMs = Math.max(
    initialDelayMs,
    options.maxDelayMs ?? DEFAULT_CLOUDKIT_MAX_DELAY_MS,
  );
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const canRetryCloudKit = !STAPLED_CONTAINER.test(file) && maxWaitMs > 0;
  const startedAt = now();
  let delayMs = initialDelayMs;
  let attempt = 0;

  while (true) {
    attempt += 1;
    const { exitCode, stderr } = await runner.runCommand(CODESIGN_PATH, [
      '--verify',
      '--strict',
      '--check-notarization',
      '-R=notarized',
      file,
    ]);
    if (exitCode === 0) {
      if (attempt > 1) {
        const elapsedSec = Math.round(Math.max(0, now() - startedAt) / 1_000);
        options.say?.(
          `· notarization: Apple CloudKit ticket confirmed for ${label} on attempt ${attempt} (${elapsedSec}s)`,
        );
      }
      return;
    }

    const elapsedMs = Math.max(0, now() - startedAt);
    const remainingMs = maxWaitMs - elapsedMs;
    if (
      canRetryCloudKit &&
      exitCode === 3 &&
      CLOUDKIT_TICKET_PENDING.test(stderr) &&
      remainingMs > 0
    ) {
      const waitMs = Math.min(delayMs, remainingMs);
      const elapsedSec = Math.round(elapsedMs / 1_000);
      const budgetSec = Math.round(maxWaitMs / 1_000);
      const waitSec = Math.max(1, Math.round(waitMs / 1_000));
      options.say?.(
        `· notarization: waiting for Apple CloudKit ticket for ${label} (attempt ${attempt}, ${elapsedSec}s/${budgetSec}s; retrying in ${waitSec}s)`,
      );
      await sleep(waitMs);
      delayMs = Math.min(maxDelayMs, Math.round(delayMs * 1.5));
      continue;
    }

    const detail = stderr.trim();
    const suffix =
      attempt > 1
        ? ` after ${attempt} attempts over ${Math.round(elapsedMs / 1_000)}s`
        : '';
    throw new InstallableReleaseError(
      'installable-release-not-notarized',
      `Apple has not notarized ${label}${suffix}: ${detail}`,
    );
  }
}

async function verifyNotarizedArchive(
  archive: string,
  runner: MacosCommandRunner,
  options: NotarizationCheckOptions = {},
): Promise<void> {
  const name = path.basename(archive);
  const listed = await runFiniteCommand({
    argv: ['tar', '-tzf', archive],
    cwd: path.dirname(archive),
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: TAR_MAX_OUTPUT_BYTES } },
    timeoutMs: TAR_TIMEOUT_MS,
  });
  if (listed.exitCode !== 0)
    throw new InstallableReleaseError(
      'installable-release-not-notarized',
      `${name} cannot be read as a tar.gz archive: ${commandText(listed, 'stderr', { trim: true })}`,
    );
  const unsafe = commandText(listed, 'stdout', { trim: true })
    .split('\n')
    .find((entry) => entry !== '' && UNSAFE_ARCHIVE_ENTRY.test(entry));
  if (unsafe !== undefined)
    throw new InstallableReleaseError(
      'installable-release-not-notarized',
      `${name} holds an unsafe path (${unsafe}) and cannot be verified`,
    );
  await withRunScratch({ prefix: 'notarize-verify' }, async (scratch) => {
    const unpacked = await runFiniteCommand({
      argv: ['tar', '-xozf', archive, '-C', scratch.root],
      cwd: scratch.root,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: TAR_MAX_OUTPUT_BYTES } },
      timeoutMs: TAR_TIMEOUT_MS,
    });
    if (unpacked.exitCode !== 0)
      throw new InstallableReleaseError(
        'installable-release-not-notarized',
        `${name} could not be unpacked for notarization check: ${commandText(unpacked, 'stderr', { trim: true })}`,
      );
    const targets = await collectMacosTargets(scratch.root);
    if (targets.length === 0)
      throw new InstallableReleaseError(
        'installable-release-not-notarized',
        `${name} holds no macOS binary or application to verify`,
      );
    await Promise.all(
      targets.map((target) =>
        verifyNotarizedFile(
          target,
          `${name} (${path.relative(scratch.root, target)})`,
          runner,
          options,
        ),
      ),
    );
  });
}

export interface NotarizeReleaseOptions {
  /** The id of the product: it names the variables and the files of the credentials. */
  readonly id: string;
  /** Signed programs, apps and disk images. Apple looks at each by itself, all at the same time. */
  readonly paths: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly runner?: MacosCommandRunner;
}

/** The credentials, or a refusal: a release for everybody never goes on without Apple. */
async function requireNotary(
  options: NotarizeReleaseOptions,
): Promise<NotaryCredentials> {
  const credentials = await readNotaryCredentials(options);
  if (credentials === null)
    throw new InstallableReleaseError(
      'installable-release-notary-missing',
      `nothing says how ${options.id} signs in to Apple; keep a profile with xcrun notarytool store-credentials and write its name into ${publisherFile(options, 'notary-profile')}`,
    );
  return credentials;
}

/**
 * Let Apple check what was signed, and wait for the answer. Without credentials it refuses: a build for
 * one's own machines does not call this at all.
 */
export async function notarizeRelease(options: NotarizeReleaseOptions): Promise<void> {
  const credentials = await requireNotary(options);
  await Promise.all(
    options.paths.map((file) =>
      notarizeMacosApp({
        path: path.resolve(file),
        credentials,
        ...(options.runner === undefined ? {} : { runner: options.runner }),
      }),
    ),
  );
}

/**
 * Refuse a Mac program, application, or `.tar.gz`/`.tgz` archive holding Mac binaries that Apple has
 * not notarized. Every Mach-O binary and `.app` bundle inside an archive is verified, and an archive
 * with none is refused. For standalone Mach-O binaries (which cannot be stapled), retries bounded
 * Apple CloudKit ticket propagation (`exit 3` with `test-requirement: code failed to satisfy`) up to
 * 6 minutes with visible backoff logs before failing closed. It asks `codesign`, so it runs on a Mac.
 */
export async function requireNotarized(
  files: readonly string[],
  runner: MacosCommandRunner = createDefaultMacosCommandRunner(),
  options: NotarizationCheckOptions = {},
): Promise<void> {
  await Promise.all(
    files.map((file) =>
      TAR_ARCHIVE.test(file)
        ? verifyNotarizedArchive(file, runner, options)
        : verifyNotarizedFile(file, path.basename(file), runner, options),
    ),
  );
}
