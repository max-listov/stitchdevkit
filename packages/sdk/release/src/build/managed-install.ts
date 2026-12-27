import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  ambientEnvironmentWith,
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  type CommandOutput,
  runFiniteCommand,
} from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import {
  boundedEngineCommandPath,
  runStageCommand,
  type StageOperatorInput,
} from '../engine/command.ts';
import { writeOperatorDescriptor } from '../engine/command-output.ts';
import { type ManagedInstall, ManagedInstallSchema } from './managed-install-contract.ts';
import { withOperatorInstallCache } from './operator-install-cache.ts';

function contained(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}
/**
 * Where `directory` must physically be: the same place under the scratch's physical root as it is
 * under the scratch as named. A link above the scratch (macOS `/var` → `/private/var`) moves
 * both alike; a link inside it, or a directory outside it, makes the two differ.
 */
function expectedPhysical(
  scratch: { named: string; physical: string },
  directory: string,
): string | null {
  const absolute = path.resolve(directory);
  for (const base of [scratch.named, scratch.physical]) {
    if (absolute === base) return scratch.physical;
    if (contained(base, absolute))
      return path.join(scratch.physical, path.relative(base, absolute));
  }
  return null;
}

async function boundary(scratch: { named: string; physical: string }, directory: string) {
  const physical = await realpath(directory);
  if (physical !== expectedPhysical(scratch, directory))
    throw new Error('managed-install-boundary-outside-scratch');
  const file = path.join(physical, 'bun.lock');
  const identity = await lstat(file);
  if (!identity.isFile()) throw new Error('managed-install-lockfile-not-regular');
  return {
    directory: physical,
    file,
    digest: await fileSha256(file),
  };
}

/** Native Bun owns pruning semantics; every boundary keeps its frozen lock bytes. */
export async function runManagedFrozenInstall(input: {
  scratchRoot: string;
  install: ManagedInstall;
  /** A cache another owner keeps and leases to this install (a node's); never deleted here. */
  cacheRoot?: string;
  /**
   * Keep the packages in this user's install cache between runs (`withOperatorInstallCache`).
   * With neither, the install downloads into a cache of its own and deletes it.
   */
  operatorCache?: { root?: string };
  command?: StageOperatorInput;
  signal?: AbortSignal;
  env?: Record<string, string>;
  envPolicy?: 'ambient' | 'declared-only';
  onOutput?: Extract<CommandOutput, { stream: unknown }>['stream'];
  timeoutMs: number;
  maxOutputBytes: number;
}): Promise<void> {
  const install = ManagedInstallSchema.parse(input.install);
  const root = await realpath(input.scratchRoot);
  const scratch = { named: path.resolve(input.scratchRoot), physical: root };
  const boundaries = await Promise.all(
    install.boundaries.map((directory) => boundary(scratch, directory)),
  );
  if (new Set(boundaries.map((entry) => entry.directory)).size !== boundaries.length)
    throw new Error('managed-install-boundary-duplicate');
  if (input.operatorCache) {
    const lockfileDigest = sha256Hex(boundaries.map((entry) => entry.digest).join('\n'));
    return withOperatorInstallCache(
      {
        lockfileDigest,
        ...(input.operatorCache.root ? { root: input.operatorCache.root } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      },
      (cache) => installInto(input, scratch, boundaries, cache, false),
    );
  }
  /*
   * Bun extracts each package into `.<hash>-<n>.<name>` under its temporary directory and moves it into
   * the cache afterwards; an install stopped in between (deadline, kill) leaves that directory behind.
   * Ambient, that directory is the machine's `/tmp`, which no run owns; here it is inside the scratch the
   * run disposes of.
   */
  const temporary = path.join(root, 'node_modules/.cache/bun-temporary');
  await mkdirExactMode(temporary, { recursive: true, mode: 0o700 });
  if (input.cacheRoot)
    return installInto(
      input,
      scratch,
      boundaries,
      { packages: input.cacheRoot, temporary },
      false,
    );
  const packages = await mkdtemp(path.join(root, 'node_modules/.cache/devkit-install-'));
  return installInto(input, scratch, boundaries, { packages, temporary }, true);
}

type InstallBoundary = Awaited<ReturnType<typeof boundary>>;

async function installInto(
  input: Parameters<typeof runManagedFrozenInstall>[0],
  scratch: { named: string; physical: string },
  boundaries: readonly InstallBoundary[],
  { packages: cache, temporary }: { packages: string; temporary: string },
  disposable: boolean,
): Promise<void> {
  const started = performance.now();
  const execute = async (directory: string, args: string[]) => {
    const timeoutMs = Math.max(
      1,
      Math.floor(input.timeoutMs - (performance.now() - started)),
    );
    input.signal?.throwIfAborted();
    if (input.command)
      return runStageCommand({
        ...input.command,
        descendants: input.command.descendants,
        output: 'operator',
        args,
        cwd: directory,
        env: {
          ...input.command.env,
          BUN_INSTALL_CACHE_DIR: cache,
          BUN_INSTALL_GLOBAL_STORE: '0',
          BUN_TMPDIR: temporary,
        },
        timeoutMs,
      });
    const installEnvironment = {
      ...input.env,
      BUN_INSTALL_CACHE_DIR: cache,
      BUN_INSTALL_GLOBAL_STORE: '0',
      BUN_TMPDIR: temporary,
    };
    const result = await runFiniteCommand({
      argv: [
        Bun.which('bun', { PATH: boundedEngineCommandPath() }) ??
          (() => {
            throw new Error('managed-install-bun-unavailable');
          })(),
        ...args,
      ],
      cwd: directory,
      environment:
        (input.envPolicy ?? 'ambient') === 'ambient'
          ? ambientEnvironmentWith({
              ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
              ...installEnvironment,
            })
          : { declared: installEnvironment },
      // `bun install` runs its lifecycle scripts inside the command; none may outlive it.
      descendants: 'terminate-after-leader',
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs,
      output: {
        stream:
          input.onOutput ??
          ((bytes, _channel, signal) => writeOperatorDescriptor(2, bytes, signal)),
        maxBytes: input.maxOutputBytes,
      },
    });
    if (result.exitCode !== 0 || result.signal !== null)
      throw new Error(
        `managed-install-command-failed: ${args.join(' ')}; exit=${result.exitCode}; signal=${result.signal}`,
      );
  };
  const failures: unknown[] = [];
  try {
    for (const entry of boundaries) {
      const assertFrozen = async () => {
        const current = await boundary(scratch, entry.directory);
        if (current.digest !== entry.digest)
          throw new Error('managed-install-lockfile-changed');
      };
      await assertFrozen();
      await execute(
        entry.directory,
        input.command?.args ?? ['install', '--frozen-lockfile'],
      );
      await assertFrozen();
      await execute(entry.directory, ['prune']);
      await assertFrozen();
    }
  } catch (error) {
    failures.push(error);
  }
  // A failed runner may lack cleanup evidence; its owning disposable scope retains the tree.
  if (disposable && failures.length === 0) {
    try {
      await rm(cache, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'managed-install-cleanup-failed');
}

/** Custom installs retain their declared semantics; exact frozen Bun installs own prune. */
export async function runDisposableInstall(
  input: StageOperatorInput,
  scratchRoot: string,
  options: { operatorCache?: { root?: string } } = {},
): Promise<void> {
  if (
    path.basename(input.command) !== 'bun' ||
    input.args.join(' ') !== 'install --frozen-lockfile'
  )
    return runStageCommand(input);
  return runManagedFrozenInstall({
    scratchRoot,
    install: { boundaries: [input.cwd] },
    ...(options.operatorCache ? { operatorCache: options.operatorCache } : {}),
    command: input,
    signal: input.signal,
    timeoutMs: input.timeoutMs ?? 600_000,
    maxOutputBytes: input.maxOutputBytes ?? 4_194_304,
  });
}
