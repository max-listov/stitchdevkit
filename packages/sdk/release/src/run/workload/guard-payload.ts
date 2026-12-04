import { ambientEnvironmentWithoutInspector } from '../../../../src/command.ts';
import {
  type CommandOutcome,
  type CommandSpec,
  runFiniteCommand,
} from '../../../../src/index.ts';
import { runManagedFrozenInstall } from '../../build/managed-install.ts';
import { writeOperatorDescriptor } from '../../engine/command-output.ts';
import type { RunWorkloadManifest } from './contract.ts';
import { normalizeWorkloadPriority } from './priority.ts';

/** The processes the guard starts for the payload; a test records the calls instead. */
export interface PayloadDeps {
  install: typeof runManagedFrozenInstall;
  command(spec: CommandSpec): Promise<CommandOutcome>;
  normalizePriority?: typeof normalizeWorkloadPriority;
}

const realPayloadDeps: PayloadDeps = {
  install: runManagedFrozenInstall,
  command: runFiniteCommand,
};

/** The payload's bytes belong to the caller: stdout and stderr go to the operator descriptors untouched. */
function streamToOperator(
  bytes: Uint8Array,
  channel: 'stdout' | 'stderr',
  signal: AbortSignal,
): Promise<void> {
  return writeOperatorDescriptor(channel === 'stdout' ? 1 : 2, bytes, signal);
}

/**
 * The finite command that runs the payload of a manifest.
 *
 * It runs in its own process group and stops by group: the guard accounts for the tree the
 * payload leaves and closes the cgroup, so the command leaves descendants on purpose. Stdin
 * arrives base64 in the manifest and an absent stdin stays absent instead of becoming an empty
 * buffer; `killGraceMs` is the stop policy's grace, not an option of the command.
 */
export function guardPayloadSpec(
  manifest: RunWorkloadManifest,
  signal: AbortSignal,
  ambient: Readonly<Record<string, string | undefined>> = Bun.env,
): CommandSpec {
  const { payload } = manifest;
  return {
    argv: [payload.executable, ...payload.args],
    cwd: payload.cwd,
    environment:
      payload.envPolicy === 'ambient'
        ? ambientEnvironmentWithoutInspector(payload.env, ambient)
        : { declared: payload.env },
    stop: { target: 'group', graceMs: payload.killGraceMs },
    descendants: {
      leave:
        'the payload owns its process tree; the scope guard accounts for it and closes the cgroup',
    },
    ...(payload.stdin === undefined
      ? {}
      : { stdin: Buffer.from(payload.stdin, 'base64') }),
    signal,
    timeoutMs: payload.timeoutMs,
    cleanupTimeoutMs: payload.cleanupTimeoutMs,
    output: { stream: streamToOperator, maxBytes: payload.maxOutputBytes },
  };
}

/** The frozen install the manifest declares, then the payload command. */
export async function runGuardPayload(
  manifest: RunWorkloadManifest,
  signal: AbortSignal,
  deps: PayloadDeps = realPayloadDeps,
): Promise<CommandOutcome> {
  signal.throwIfAborted();
  await (deps.normalizePriority ?? normalizeWorkloadPriority)(
    manifest.oomScoreAdjust ?? 0,
  );
  if (manifest.install) {
    await deps.install({
      scratchRoot: manifest.scratchRoot,
      install: manifest.install,
      cacheRoot: manifest.installCacheRoot,
      signal,
      env: manifest.payload.env,
      envPolicy: manifest.payload.envPolicy,
      timeoutMs: manifest.payload.timeoutMs,
      maxOutputBytes: manifest.payload.maxOutputBytes,
    });
  }
  signal.throwIfAborted();
  return deps.command(guardPayloadSpec(manifest, signal));
}
