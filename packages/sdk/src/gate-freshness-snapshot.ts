import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { gateExclusion, trackedFiles } from './accountability/digests.ts';
import { canonicalDigest, sha256Hex } from './canonical-json.ts';
import { commandText, runFiniteCommand } from './command.ts';
import { isMissing, lstatOrNull } from './fs-presence.ts';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from './wire-primitives.ts';

/**
 * Worktree snapshot and Git-boundary verification primitives for out-of-Git gate freshness
 * receipts.
 */

const HASH_BATCH_SIZE = 64;
const GIT_QUERY_TIMEOUT_MS = 60_000;
const GIT_QUERY_MAX_BYTES = 1024 * 1024;

export const GateFreshnessModeSchema = z.enum(['full', 'selective']);
export type GateFreshnessMode = z.infer<typeof GateFreshnessModeSchema>;

const GateFreshnessFileEntrySchema = z.strictObject({
  kind: z.enum(['file', 'symlink', 'directory']),
  sha256: Sha256HexSchema,
  executable: z.boolean(),
});
export type GateFreshnessFileEntry = z.infer<typeof GateFreshnessFileEntrySchema>;

export const GateFreshnessReceiptSchema = z.strictObject({
  schema: z.literal('gate-freshness-receipt/v1'),
  schemaVersion: z.literal(1),
  root: z.string().min(1),
  recordedAt: UtcInstantSchema,
  mode: GateFreshnessModeSchema,
  headCommit: GitShaSchema.nullable(),
  excludedPaths: z.array(z.string().min(1)),
  excludedPatterns: z.array(z.string().min(1)),
  worktreeFingerprint: Sha256HexSchema,
  files: z.record(z.string().min(1), GateFreshnessFileEntrySchema),
  receiptDigest: Sha256HexSchema,
});
export type GateFreshnessReceipt = z.infer<typeof GateFreshnessReceiptSchema>;

export interface GateWorktreeSnapshot {
  readonly headCommit: string | null;
  readonly excludedPaths: readonly string[];
  readonly excludedPatterns: readonly string[];
  readonly worktreeFingerprint: string;
  readonly files: Readonly<Record<string, GateFreshnessFileEntry>>;
}

export interface GitBoundaries {
  readonly realRoot: string;
  readonly toplevel: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
}

async function resolveWithMissingTail(target: string): Promise<string> {
  const absolute = path.resolve(target);
  const tail: string[] = [];
  let cursor = absolute;
  for (;;) {
    try {
      const real = await realpath(cursor);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) return absolute;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function runGitQuery(
  cwd: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const outcome = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: GIT_QUERY_MAX_BYTES } },
    timeoutMs: GIT_QUERY_TIMEOUT_MS,
  });
  return {
    exitCode: outcome.exitCode ?? 1,
    stdout: commandText(outcome, 'stdout', { trim: true }),
    stderr: commandText(outcome, 'stderr', { trim: true }),
  };
}

async function hasEnclosingGitMarker(startDir: string): Promise<boolean> {
  if (Bun.env.GIT_DIR !== undefined && Bun.env.GIT_DIR.length > 0) return true;
  let cursor = path.resolve(startDir);
  for (;;) {
    if ((await lstatOrNull(path.join(cursor, '.git'))) !== null) return true;
    const parent = path.dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

export async function resolveGitBoundaries(root: string): Promise<GitBoundaries> {
  const realRoot = await realpath(path.resolve(root));
  const inside = await runGitQuery(realRoot, ['rev-parse', '--is-inside-work-tree']);
  if (inside.exitCode !== 0) {
    if (!(await hasEnclosingGitMarker(realRoot))) {
      throw new Error(
        `gate-freshness-not-git-worktree: ${realRoot} is not inside a Git working tree`,
      );
    }
    throw new Error(
      `gate-freshness-git-failed: git rev-parse failed in ${realRoot}: ${inside.stderr || `exit ${inside.exitCode}`}`,
    );
  }
  if (inside.stdout !== 'true') {
    throw new Error(
      `gate-freshness-not-git-worktree: ${realRoot} is not inside a Git working tree`,
    );
  }
  const paths = await runGitQuery(realRoot, [
    'rev-parse',
    '--show-toplevel',
    '--absolute-git-dir',
    '--git-common-dir',
  ]);
  if (paths.exitCode !== 0) {
    throw new Error(
      `gate-freshness-git-failed: cannot resolve Git boundaries for ${realRoot}: ${paths.stderr || `exit ${paths.exitCode}`}`,
    );
  }
  const [rawTop = '', rawGitDir = '', rawCommonDir = ''] = paths.stdout.split('\n');
  const toplevel = await realpath(path.resolve(realRoot, rawTop));
  const gitDir = await realpath(path.resolve(realRoot, rawGitDir));
  const gitCommonDir = await realpath(path.resolve(realRoot, rawCommonDir));
  return { realRoot, toplevel, gitDir, gitCommonDir };
}

export async function assertOutsideGitBoundaries(
  boundaries: GitBoundaries,
  targetPath: string,
): Promise<void> {
  const resolvedTarget = await resolveWithMissingTail(targetPath);
  const forbidden = [
    boundaries.realRoot,
    boundaries.toplevel,
    boundaries.gitDir,
    boundaries.gitCommonDir,
  ];
  for (const dir of forbidden) {
    if (resolvedTarget === dir || resolvedTarget.startsWith(`${dir}${path.sep}`)) {
      throw new Error(
        `gate-freshness-receipt-inside-checkout: receipt path ${targetPath} lies inside Git boundary ${dir}; receipts must stay outside Git`,
      );
    }
  }
}

/**
 * A listed directory is a gitlink: the commit its checkout stands on is its content, so moving
 * a submodule to another commit makes the tree stale. A gitlink with no checkout of its own
 * (an uninitialised submodule) has no commit to name and hashes as empty.
 */
async function gitlinkHead(directory: string): Promise<string> {
  const top = await runGitQuery(directory, ['rev-parse', '--show-toplevel']);
  if (top.exitCode !== 0 || path.resolve(top.stdout) !== (await realpath(directory)))
    return '';
  const head = await runGitQuery(directory, ['rev-parse', 'HEAD']);
  return head.exitCode === 0 ? head.stdout : '';
}

async function hashOneFile(
  root: string,
  file: string,
): Promise<[string, GateFreshnessFileEntry]> {
  const absolute = path.join(root, file);
  const metadata = await lstat(absolute);
  if (metadata.isSymbolicLink()) {
    const target = await readlink(absolute);
    return [file, { kind: 'symlink', sha256: sha256Hex(target), executable: false }];
  }
  if (metadata.isFile()) {
    const bytes = await readFile(absolute);
    return [
      file,
      {
        kind: 'file',
        sha256: sha256Hex(bytes),
        executable: Boolean(metadata.mode & 0o111),
      },
    ];
  }
  if (metadata.isDirectory()) {
    return [
      file,
      {
        kind: 'directory',
        sha256: sha256Hex(await gitlinkHead(absolute)),
        executable: false,
      },
    ];
  }
  throw new Error(`gate-freshness-unsupported-entry: ${file} is not a file or symlink`);
}

/**
 * Captures the exact worktree manifest and fingerprint of a Git directory.
 *
 * Callers running an isolated gate snapshot (such as `scripts/gates.ts`) capture this
 * immediately after creating the snapshot — before handing ownership to an unprivileged
 * gate account — and hand the captured manifest to `recordGateFreshnessReceipt` once the
 * gate passes.
 */
export async function captureGateWorktreeSnapshot(input: {
  root: string;
  excludedPaths?: readonly string[];
  excludedPatterns?: readonly string[];
}): Promise<GateWorktreeSnapshot> {
  const boundaries = await resolveGitBoundaries(input.root);
  const head = await runGitQuery(boundaries.realRoot, ['rev-parse', '--verify', 'HEAD']);
  const headCommit =
    head.exitCode === 0 && GitShaSchema.safeParse(head.stdout).success
      ? head.stdout
      : null;

  const excludedPaths = [...(input.excludedPaths ?? [])].sort();
  const excludedPatterns = [...(input.excludedPatterns ?? [])].sort();
  const excluded = gateExclusion({ excludedPaths, excludedPatterns });
  const listed = (await trackedFiles(boundaries.realRoot)).filter(
    (file) => !excluded(file),
  );
  const files: Record<string, GateFreshnessFileEntry> = Object.create(null);
  for (let offset = 0; offset < listed.length; offset += HASH_BATCH_SIZE) {
    const settled = await Promise.allSettled(
      listed
        .slice(offset, offset + HASH_BATCH_SIZE)
        .map((file) => hashOneFile(boundaries.realRoot, file)),
    );
    for (const outcome of settled) {
      if (outcome.status === 'rejected') throw outcome.reason;
      const [file, entry] = outcome.value;
      files[file] = entry;
    }
  }
  const worktreeFingerprint = canonicalDigest({
    excludedPaths,
    excludedPatterns,
    files,
  });
  return { headCommit, excludedPaths, excludedPatterns, worktreeFingerprint, files };
}
