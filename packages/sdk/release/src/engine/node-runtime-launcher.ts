import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { presenceOf } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { NodeRuntimeLauncher } from '../contract/node-runtime-launcher.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import { RELEASE_CURRENT_LINK } from '../contract/static-site-contract.ts';
import {
  installNodeBunRuntime,
  nodeRuntimesDirectory,
  parseNodeRuntimeExecutablePath,
  verifyInstalledNodeRuntimeLauncher,
} from '../runtime/node-runtime-store.ts';
import type { ReleaseMetadata } from './evidence-schema.ts';
import { getActiveReleaseSha } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';

const LooseRetainedMetadataSchema = z.object({
  runtimeGenerations: z
    .record(
      z.string(),
      z.object({
        boot: z.object({
          interpreter: z.string().min(1).optional(),
          launcherSha256: Sha256HexSchema.optional(),
        }),
      }),
    )
    .optional(),
});

interface RecordedLauncher {
  executable: string;
  sha256?: string;
}

/** Names of systemd processes/schedules whose declaration omits an explicit launcher. */
function nodeManagedLauncherProcesses(project: ReleaseProject): {
  processes: string[];
  schedules: string[];
} {
  const bindings = project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd') return { processes: [], schedules: [] };
  const processes = Object.entries(bindings.processes)
    .filter(
      ([, binding]) => binding.boot !== undefined && binding.boot.launcher === undefined,
    )
    .map(([name]) => name)
    .sort();
  const schedules = Object.entries(bindings.schedules ?? {})
    .filter(([, binding]) => binding.launcher === undefined)
    .map(([name]) => name)
    .sort();
  return { processes, schedules };
}

function projectUsesNodeRuntimeLauncher(project: ReleaseProject): boolean {
  const { processes, schedules } = nodeManagedLauncherProcesses(project);
  return processes.length > 0 || schedules.length > 0;
}

async function storeDirectoryAliases(nodeStateRoot?: string): Promise<string[]> {
  if (!nodeStateRoot) return [];
  const declared = nodeRuntimesDirectory(nodeStateRoot);
  const resolved = await presenceOf(() => realpath(declared));
  if (resolved.status === 'ok' && resolved.value !== declared) {
    return [resolved.value, declared];
  }
  return [declared];
}

async function readRecordedLaunchers(input: {
  releaseRoot: string;
  expectedProcesses?: readonly string[];
  expectedSchedules?: readonly string[];
}): Promise<RecordedLauncher[]> {
  const processFilter = input.expectedProcesses ? new Set(input.expectedProcesses) : null;
  const scheduleFilter = input.expectedSchedules
    ? new Set(input.expectedSchedules)
    : null;
  const recorded: RecordedLauncher[] = [];
  const metadataFile = path.join(input.releaseRoot, '.release.json');
  const metadataPresence = await presenceOf(() => readFile(metadataFile, 'utf8'));
  if (metadataPresence.status === 'unavailable') {
    throw new Error(`node-runtime-launcher-unreadable: could not read ${metadataFile}`, {
      cause: metadataPresence.cause,
    });
  }
  if (metadataPresence.status === 'ok') {
    const parsed = LooseRetainedMetadataSchema.parse(JSON.parse(metadataPresence.value));
    for (const [name, generation] of Object.entries(parsed.runtimeGenerations ?? {})) {
      if (processFilter && !processFilter.has(name)) continue;
      if (generation.boot.interpreter) {
        recorded.push({
          executable: generation.boot.interpreter,
          ...(generation.boot.launcherSha256
            ? { sha256: generation.boot.launcherSha256 }
            : {}),
        });
      }
    }
  }
  const manifestFile = path.join(input.releaseRoot, '.release', 'runtime-manifest.json');
  const manifestPresence = await presenceOf(() => readFile(manifestFile, 'utf8'));
  if (manifestPresence.status === 'unavailable') {
    throw new Error(`node-runtime-launcher-unreadable: could not read ${manifestFile}`, {
      cause: manifestPresence.cause,
    });
  }
  if (manifestPresence.status === 'ok') {
    const manifest = ProductionRuntimeManifestSchema.parse(
      JSON.parse(manifestPresence.value),
    );
    for (const target of manifest.targets) {
      if (target.kind !== 'systemd') continue;
      const processName = target.operator?.process ?? target.id;
      const boot = target.operator?.boot;
      if (boot?.launcher && (!processFilter || processFilter.has(processName))) {
        recorded.push({
          executable: boot.launcher,
          ...(boot.launcherSha256 ? { sha256: boot.launcherSha256 } : {}),
        });
      }
      const schedule = target.operator?.schedule;
      if (schedule?.launcher && (!scheduleFilter || scheduleFilter.has(processName))) {
        recorded.push({
          executable: schedule.launcher,
          ...(schedule.launcherSha256 ? { sha256: schedule.launcherSha256 } : {}),
        });
      }
    }
  }
  return recorded;
}

/**
 * Reads and strictly verifies the node-managed launcher recorded by a retained release.
 * Returns `null` when the release directory has no metadata or manifest yet.
 */
async function readRetainedNodeRuntimeLauncher(input: {
  releaseRoot: string;
  nodeStateRoot?: string;
  expectedProcesses?: readonly string[];
  expectedSchedules?: readonly string[];
}): Promise<NodeRuntimeLauncher | null> {
  const recorded = await readRecordedLaunchers(input);
  if (recorded.length === 0) return null;
  const aliases = await storeDirectoryAliases(input.nodeStateRoot);
  const byExecutable = new Map<string, Set<string>>();
  for (const entry of recorded) {
    let digests = byExecutable.get(entry.executable);
    if (!digests) {
      digests = new Set();
      byExecutable.set(entry.executable, digests);
    }
    if (entry.sha256) digests.add(entry.sha256);
  }
  if (byExecutable.size > 1) {
    throw new Error(
      `node-runtime-launcher-ambiguous: retained release ${input.releaseRoot} names multiple launchers (${[...byExecutable.keys()].sort().join(', ')})`,
    );
  }
  const [first] = [...byExecutable.entries()];
  if (!first) return null;
  const [executable, digests] = first;
  if (digests.size > 1) {
    throw new Error(
      `node-runtime-launcher-ambiguous: retained release ${input.releaseRoot} records conflicting digests for ${executable}`,
    );
  }
  const [sha256] = [...digests];
  const parsedFromStore =
    aliases.length > 0 ? parseNodeRuntimeExecutablePath(executable, aliases) : null;
  if (parsedFromStore && !sha256) {
    throw new Error(
      `runtime-generation-launcher-unproven: retained release ${input.releaseRoot} references node runtime ${executable} without launcherSha256`,
    );
  }
  if (sha256) {
    await verifyInstalledNodeRuntimeLauncher({
      executable,
      expectedSha256: sha256,
      subject: path.basename(input.releaseRoot),
    });
  }
  return {
    executable,
    ...(sha256 ? { sha256 } : {}),
    ...(parsedFromStore ? { version: parsedFromStore.version } : {}),
  };
}

/**
 * Binds `project.nodeRuntimeLauncher` for a release run or retained verification/rollback.
 *
 * - Projects with explicit `runtime.launcher` (and explicit per-role launchers) are returned
 *   unchanged, preserving full priority for declared launchers.
 * - Retained commands (`rollback`, `deploy`, `verify`, automatic recovery) adopt and strictly
 *   verify the launcher sealed into `<runtimeRoot>/releases/<sha>` rather than the current
 *   host Bun, so a rollback restores the Bun the earlier release was gated with.
 * - Fresh candidate commands (`bootstrap`, `auto`, `rehearse`, `prewarm`) install the gate's
 *   Bun binary (`process.execPath`) atomically into `<nodeStateRoot>/runtimes/bun-<ver>-<sha12>/bun`
 *   (unless re-running against an already-serving release, whose sealed launcher is kept).
 */
export async function withResolvedNodeRuntimeLauncher<
  Project extends ReleaseProject,
>(input: {
  project: Project;
  sha: string;
  command: ReleaseOptions['command'];
  nodeStateRoot?: string;
  mode?: 'admit' | 'retained-only';
  sourceExecutable?: string;
  version?: string;
}): Promise<Project> {
  if (!projectUsesNodeRuntimeLauncher(input.project)) return input.project;
  const managed = nodeManagedLauncherProcesses(input.project);
  const retainedOnly =
    input.mode === 'retained-only' ||
    input.command === 'rollback' ||
    input.command === 'deploy' ||
    input.command === 'verify';

  if (retainedOnly) {
    const releaseRoot = path.join(
      releaseRuntimeRoot(input.project),
      'releases',
      input.sha,
    );
    const retained = await readRetainedNodeRuntimeLauncher({
      releaseRoot,
      nodeStateRoot: input.nodeStateRoot,
      expectedProcesses: managed.processes,
      expectedSchedules: managed.schedules,
    });
    if (retained) return { ...input.project, nodeRuntimeLauncher: retained };
    if (input.project.nodeRuntimeLauncher) {
      if (input.project.nodeRuntimeLauncher.sha256) {
        await verifyInstalledNodeRuntimeLauncher({
          executable: input.project.nodeRuntimeLauncher.executable,
          expectedSha256: input.project.nodeRuntimeLauncher.sha256,
          subject: input.sha,
        });
      }
      return input.project;
    }
    throw new Error(
      `node-runtime-launcher-missing: retained release ${input.sha} at ${releaseRoot} records no runtime launcher`,
    );
  }

  if (input.project.runtimeRoot) {
    const runtimeRoot = path.resolve(input.project.runtimeRoot);
    const releasesRoot = path.join(runtimeRoot, 'releases');
    const activeSha = await getActiveReleaseSha({
      currentLink: path.join(runtimeRoot, RELEASE_CURRENT_LINK),
      releasesRoot,
    });
    if (activeSha === input.sha) {
      const retained = await readRetainedNodeRuntimeLauncher({
        releaseRoot: path.join(releasesRoot, input.sha),
        nodeStateRoot: input.nodeStateRoot,
        expectedProcesses: managed.processes,
        expectedSchedules: managed.schedules,
      });
      if (retained) return { ...input.project, nodeRuntimeLauncher: retained };
    }
  }

  if (input.project.nodeRuntimeLauncher) {
    if (input.project.nodeRuntimeLauncher.sha256) {
      await verifyInstalledNodeRuntimeLauncher({
        executable: input.project.nodeRuntimeLauncher.executable,
        expectedSha256: input.project.nodeRuntimeLauncher.sha256,
        subject: input.sha,
      });
    }
    return input.project;
  }

  if (!input.nodeStateRoot) {
    throw new Error(
      'node-runtime-store-unavailable: runtime.launcher is omitted, so nodeStateRoot is required to install the gate Bun runtime',
    );
  }
  const installed = await installNodeBunRuntime({
    nodeStateRoot: input.nodeStateRoot,
    sourceExecutable: input.sourceExecutable,
    version: input.version,
  });
  return {
    ...input.project,
    nodeRuntimeLauncher: {
      executable: installed.executable,
      sha256: installed.sha256,
      version: installed.version,
    },
  };
}

/**
 * Verifies an already-prepared candidate's recorded launcher matches the current run's
 * node runtime launcher. Mismatches cause unserved candidates to be rebuilt under the
 * new Bun while bound candidates remain protected.
 */
export async function assertCandidateRuntimeLauncherMatches(
  options: ReleaseOptions,
  metadata: ReleaseMetadata,
): Promise<void> {
  const expected = options.project.nodeRuntimeLauncher;
  if (!expected) return;
  const { processes } = nodeManagedLauncherProcesses(options.project);
  for (const processName of processes) {
    const generation = metadata.runtimeGenerations?.[processName];
    if (!generation) {
      throw new Error(
        `node-runtime-launcher-changed: candidate ${options.sha} lacks generation record for ${processName}`,
      );
    }
    if (generation.boot.interpreter !== expected.executable) {
      throw new Error(
        `node-runtime-launcher-changed: candidate ${options.sha} was prepared with launcher ${generation.boot.interpreter ?? 'none'}, expected ${expected.executable}`,
      );
    }
    if (expected.sha256 && generation.boot.launcherSha256 !== expected.sha256) {
      throw new Error(
        `node-runtime-launcher-changed: candidate ${options.sha} was prepared with launcher digest ${generation.boot.launcherSha256 ?? 'none'}, expected ${expected.sha256}`,
      );
    }
    if (generation.boot.launcherSha256) {
      await verifyInstalledNodeRuntimeLauncher({
        executable: generation.boot.interpreter,
        expectedSha256: generation.boot.launcherSha256,
        subject: `${options.sha}/${processName}`,
      });
    }
  }
}
