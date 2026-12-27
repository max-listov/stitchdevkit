import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { commandText, runFiniteCommand } from '../../../../src/command.ts';
import { readPackageArchive } from '../../../../src/package-archive.ts';
import { packageArchiveName } from '../../../../src/package-artifact.ts';
import { DEVKIT_PACKAGE_NAME } from '../../../../src/package-identity.ts';
import { BUNDLE_MOVE_LINE } from '../../host-apps/macos-bundle/paths.ts';
import type { TrafficSwitchAsset } from '../../traffic-switch/node-install.ts';
import {
  NodeUpdateCancellationSchema,
  NodeUpdateCancelled,
  NodeUpdateCancelledInstallSchema,
} from './cancellation.ts';
import type { NodeUpdateAuthority, NodeUpdateStage } from './contract.ts';
import { readNodeUpdateInstallFailure } from './install-terminal.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import { nodeUpdateChildEnvironment } from './verification.ts';

export type NodeSurfaceApply = (input: {
  version: string;
  suiteRoot: string;
  /** Explicit archive path to install; defaults to `<suiteRoot>/stitchdevkit-<version>.tgz`. */
  archivePath?: string;
  /**
   * Archives of packages this build needs and npm does not have yet, taken from their trees: a dev
   * build carries them, a release never does.
   */
  treePackages?: readonly string[];
  /** The node's traffic switch for this machine, downloaded and checked beside the archive. */
  trafficSwitch?: TrafficSwitchAsset;
  scratchRoot: string;
  targetRoot: string;
  authority?: NodeUpdateAuthority;
  devBuildHash?: string;
  homeDirectory?: string;
  signal?: AbortSignal;
  onStage?: (stage: NodeUpdateStage, state: 'started' | 'completed') => void;
  beforeSwitch?: () => Promise<void>;
}) => Promise<{ ok: boolean; detail: string; trafficSwitch?: string }>;

/** The bound of `bun add` of the candidate archive, which compiles the surface. */
export const NODE_UPDATE_COMPILE_TIMEOUT_MS = 15 * 60_000;
/**
 * The bound of the candidate's `apps-install`: its own switch, readiness proof and rollback. It is
 * the only bound an operation inside `install` answers to; the overall deadline only asks it to
 * cancel (`cancellation.json`), which it honours before the switch and not during it.
 */
export const NODE_UPDATE_INSTALL_TIMEOUT_MS = 15 * 60_000;

/** A program inside the candidate package, by the name its `entrypoints` declare it under. */
async function candidateEntrypoint(packageRoot: string, name: string): Promise<string> {
  const root = path.join(packageRoot, 'node_modules', DEVKIT_PACKAGE_NAME);
  const metadata = z
    .object({ entrypoints: z.record(z.string(), z.string()) })
    .parse(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')));
  const target = metadata.entrypoints[name];
  if (target === undefined)
    throw new NodeUpdateRefusal('candidate-package-failed', {
      cause: new Error(`The candidate package declares no ${name} entrypoint`),
    });
  return path.join(root, target);
}

/** The candidate's own installer owns switch, readiness proof and rollback. */
export function nodeSurfaceApply(runtime: string): NodeSurfaceApply {
  return async (input) => {
    const packageRoot = path.join(input.scratchRoot, 'package');
    await mkdir(packageRoot, { recursive: true });
    const overrides: Record<string, string> = {};
    for (const archivePath of input.treePackages ?? []) {
      const { name } = await readPackageArchive({
        archivePath,
        scratch: input.scratchRoot,
        refusal: 'tree-package',
      });
      overrides[name] = `file:${archivePath}`;
    }
    await writeFile(
      path.join(packageRoot, 'package.json'),
      `${JSON.stringify({ name: 'stitchdevkit-surface-update', private: true, overrides })}\n`,
    );
    const env = {
      ...nodeUpdateChildEnvironment({ ...input, runtime }),
      BUN_INSTALL_CACHE_DIR: path.join(input.scratchRoot, 'cache'),
    };
    input.onStage?.('compile', 'started');
    const archivePath =
      input.archivePath ??
      path.join(input.suiteRoot, packageArchiveName(DEVKIT_PACKAGE_NAME, input.version));
    const added = await runFiniteCommand({
      argv: [runtime, 'add', archivePath],
      cwd: packageRoot,
      environment: { declared: env },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 ** 2 } },
      timeoutMs: NODE_UPDATE_COMPILE_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (added.exitCode !== 0) {
      const detail =
        commandText(added, 'stderr', { trim: true }) ||
        commandText(added, 'stdout', { trim: true }) ||
        `bun add exited ${String(added.exitCode ?? added.signal ?? 'unknown')}`;
      throw new NodeUpdateRefusal('candidate-package-failed', {
        cause: new Error(detail),
      });
    }
    input.onStage?.('compile', 'completed');
    input.signal?.throwIfAborted();
    await input.beforeSwitch?.();
    input.signal?.throwIfAborted();
    input.onStage?.('install', 'started');
    let cancellationWrite = Promise.resolve();
    let cancellationWriteError: unknown;
    let cancel: (() => void) | undefined;
    let applied: { ok: boolean; detail: string; trafficSwitch?: string };
    try {
      const authorityFile = path.join(input.scratchRoot, 'expected-authority.json');
      if (input.authority)
        await writeFileAtomic(authorityFile, JSON.stringify(input.authority), {
          mode: 0o600,
        });
      const cancellationFile = path.join(input.scratchRoot, 'cancellation.json');
      cancel = () => {
        cancellationWrite = writeFileAtomic(
          cancellationFile,
          JSON.stringify(
            NodeUpdateCancellationSchema.parse({
              schema: 'node-update-cancellation/v1',
              requested: true,
            }),
          ),
          { mode: 0o600 },
        ).catch((error: unknown) => {
          cancellationWriteError = error;
        });
      };
      input.signal?.addEventListener('abort', cancel, { once: true });
      if (input.signal?.aborted) cancel();
      // Controlled cancellation waits for the installer-owned terminal transaction.
      const installed = await runFiniteCommand({
        argv: [
          runtime,
          await candidateEntrypoint(packageRoot, 'apps-install'),
          '--target-root',
          input.targetRoot,
          ...(input.authority ? ['--expected-authority', authorityFile] : []),
          ...(input.devBuildHash ? ['--dev-build-hash', input.devBuildHash] : []),
          '--cancellation-file',
          cancellationFile,
          ...(input.homeDirectory ? ['--home-directory', input.homeDirectory] : []),
          ...(input.trafficSwitch
            ? [
                '--traffic-switch-asset',
                input.trafficSwitch.path,
                '--traffic-switch-sha256',
                input.trafficSwitch.sha256,
              ]
            : []),
        ],
        cwd: packageRoot,
        environment: { declared: env },
        // The candidate installer finishes its own switch before it exits; nothing may outlive it.
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 ** 2 } },
        timeoutMs: NODE_UPDATE_INSTALL_TIMEOUT_MS,
      });
      if (installed.exitCode === 130) {
        const terminal = NodeUpdateCancelledInstallSchema.parse(
          JSON.parse(commandText(installed, 'stdout', { trim: false })),
        );
        if (terminal.status === 'cancelled') throw new NodeUpdateCancelled();
      }
      if (installed.exitCode !== 0) {
        throw readNodeUpdateInstallFailure(installed.stdout, installed.stderr);
      }
      const said = commandText(installed, 'stderr', { trim: true })
        .split('\n')
        .map((line) => line.trim());
      /* Which development jobs moved, and which stay and why: nobody else reads the installer. */
      for (const line of said) if (line.startsWith(BUNDLE_MOVE_LINE)) console.error(line);
      const trafficSwitch = said
        .filter((line) => line.startsWith('traffic-switch: '))
        .at(-1)
        ?.slice('traffic-switch: '.length);
      applied = {
        ok: true,
        detail: 'candidate installation verified',
        ...(trafficSwitch !== undefined ? { trafficSwitch } : {}),
      };
    } finally {
      if (cancel) input.signal?.removeEventListener('abort', cancel);
      await cancellationWrite;
      input.onStage?.('install', 'completed');
    }
    if (cancellationWriteError)
      throw new NodeUpdateRefusal('cancellation-request-failed', {
        cause: cancellationWriteError,
      });
    return applied;
  };
}
