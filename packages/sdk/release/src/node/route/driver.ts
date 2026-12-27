import { readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import type {
  DeploymentRouteLogSource,
  RouteLogWriterReceipt,
} from '../../contract/route-logging.ts';
import {
  boundedEngineCommandPath,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../../engine/command.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import {
  type NginxEffectiveConfig,
  readNginxEffectiveConfig,
} from '../nginx/nginx-effective-config.ts';
import { awaitWorkerTurnover } from '../nginx/worker-turnover.ts';
import { restoreNodeRouteRegistry } from './registry.ts';
import { nodeRouteReloadLockFile } from './render.ts';
import { prepareRouteLogSources } from './route-log-writer.ts';
import { waitForRouteLogWriters } from './route-log-writer-readiness.ts';
import { type DeploymentRouteCheckpoint, RETIRED_NODE_ROUTE_CONTENTS } from './schema.ts';

export type NodeRouteLock = <T>(action: () => Promise<T>) => Promise<T>;

/** App-owned upstream handoffs participate in the same node reload transaction. */
export function withNodeRouteReloadLock<T>(
  stateRoot: string,
  action: () => Promise<T>,
): Promise<T> {
  return withKernelFileLock(nodeRouteReloadLockFile(stateRoot), action);
}

/** Reload serialization is required; a missing state root is never a pass-through lock. */
export function deploymentRouteLock(
  stateRoot: string | undefined,
  provided?: NodeRouteLock,
): NodeRouteLock | null {
  if (provided) return provided;
  if (!stateRoot) return null;
  return (action) => withNodeRouteReloadLock(stateRoot, action);
}

export interface NginxFragmentDriver {
  canonicalFile?(file: string): Promise<string>;
  readFragment(file: string): Promise<string | null>;
  writeFragment(file: string, contents: string): Promise<void>;
  removeFragment(file: string): Promise<void>;
  effectiveConfig(): Promise<NginxEffectiveConfig>;
  test(): Promise<{ ok: true } | { ok: false; message: string }>;
  reload(): Promise<void>;
  prepareLogSources?(
    sources: DeploymentRouteLogSource[],
    options: { logRoot: string },
  ): Promise<void>;
  inspectLogWriters?(input: {
    sources: DeploymentRouteLogSource[];
    inventorySha256: string;
    capturedAt: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<RouteLogWriterReceipt>;
}

export function createDefaultNginxFragmentDriver(
  /** Absolute path when the node declared one; otherwise the bounded system name. */
  executable = 'nginx',
): NginxFragmentDriver & { reopenLogs(): Promise<void> } {
  return {
    canonicalFile: async (file) =>
      realpath(file).catch((error: NodeJS.ErrnoException) => {
        if (isMissing(error)) return path.resolve(file);
        throw error;
      }),
    prepareLogSources: prepareRouteLogSources,
    inspectLogWriters: waitForRouteLogWriters,
    async readFragment(file) {
      return await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (isMissing(error)) return null;
        throw error;
      });
    },
    async writeFragment(file, contents) {
      await writeFileAtomic(file, contents, { mode: 0o644, durability: 'directory' });
    },
    async removeFragment(file) {
      await unlink(file).catch((error: NodeJS.ErrnoException) => {
        if (!isMissing(error)) throw error;
      });
    },
    effectiveConfig: () => readNginxEffectiveConfig(executable),
    async test() {
      const outcome = await runStageCommand({
        command: executable,
        args: ['-t'],
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      return outcome.exitCode === 0
        ? { ok: true }
        : { ok: false, message: `${outcome.stdout}\n${outcome.stderr}`.trim() };
    },
    /** The workers open their log files again: what a rotation asks once it has renamed one. */
    async reopenLogs() {
      const outcome = await runStageCommand({
        command: executable,
        args: ['-s', 'reopen'],
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (outcome.exitCode !== 0) {
        throw new Error(`nginx reopen failed: ${outcome.stderr.trim()}`);
      }
    },
    /** Returns when the new configuration serves, not when nginx took the signal. */
    async reload() {
      const file = Bun.which(executable, { PATH: boundedEngineCommandPath() });
      const program = file === null ? null : await realpath(file);
      await awaitWorkerTurnover(
        async () => {
          const outcome = await runStageCommand({
            command: executable,
            args: ['-s', 'reload'],
            cwd: '/',
            pathPolicy: 'bounded-system',
            descendants: 'terminate-after-leader',
            timeoutMs: STAGE_QUERY_TIMEOUT_MS,
            output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
          });
          if (outcome.exitCode !== 0) {
            throw new Error(`nginx reload failed: ${outcome.stderr.trim()}`);
          }
        },
        { program },
      );
    },
  };
}
/** Put back exactly the bytes that were there, or the absence that was there. */
export async function restoreDeploymentRoute(input: {
  driver: NginxFragmentDriver;
  checkpoint: DeploymentRouteCheckpoint;
  reload?: boolean;
  /** An enclosing transaction supplies its already-held node lock. */
  lock?: <T>(action: () => Promise<T>) => Promise<T>;
}): Promise<void> {
  const stateRoot = input.checkpoint.registry?.stateRoot;
  const action = async () => {
    const current = await input.driver.readFragment(input.checkpoint.file);
    const installedSha256 =
      input.checkpoint.installedSha256 === undefined
        ? input.checkpoint.registry?.installedSha256
        : input.checkpoint.installedSha256;
    if (
      current !== input.checkpoint.previousContents &&
      (installedSha256 === null
        ? current !== null
        : current === null ||
          installedSha256 === undefined ||
          sha256Hex(current) !== installedSha256)
    )
      throw new Error('deployment-route-file-restore-conflict');
    for (const previous of input.checkpoint.retired ?? []) {
      const observed = await input.driver.readFragment(previous.file);
      if (
        observed !== (previous.installedContents ?? RETIRED_NODE_ROUTE_CONTENTS) &&
        observed !== previous.previousContents
      )
        throw new Error('deployment-route-retired-file-restore-conflict');
    }
    await restoreNodeRouteRegistry(input.checkpoint);
    for (const previous of input.checkpoint.retired ?? [])
      await input.driver.writeFragment(previous.file, previous.previousContents);
    if (input.checkpoint.previousContents === null) {
      await input.driver.removeFragment(input.checkpoint.file);
    } else {
      await input.driver.writeFragment(
        input.checkpoint.file,
        input.checkpoint.previousContents,
      );
    }
    if (input.reload !== false) await input.driver.reload();
  };
  if (input.lock) return input.lock(action);
  if (stateRoot) return withKernelFileLock(nodeRouteReloadLockFile(stateRoot), action);
  return action();
}
