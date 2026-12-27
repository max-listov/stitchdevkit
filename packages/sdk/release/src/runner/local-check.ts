import { lstat, mkdir, readlink, symlink } from 'node:fs/promises';
import path from 'node:path';
import { assertNoConsumerDevDeliveryForRelease } from '../../../src/consumer-dev-delivery.ts';
import { restoreDevkitArchive } from '../../../src/devkit-restore.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { openRunProgress } from '../../../src/run-progress.ts';
import { acquireRunScratch } from '../../../src/run-scratch.ts';
import { describeSweptRunScratch } from '../../../src/run-scratch-sweep.ts';
import { runLocalBuildResourceCheck } from '../build/build-resource-context.ts';
import { withLocalBuildFrame } from '../build/build-resource-stage.ts';
import { runDisposableInstall } from '../build/managed-install.ts';
import { sourceBenchProject } from '../build/source-install.ts';
import { declaredStageConcurrency, inWaves } from '../build/stage-concurrency.ts';
import type { ReleaseCommand } from '../contract/command-schema.ts';
import { getReleaseEnvironment, resolveReleaseCommand } from '../contract/environment.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { operatorLine } from '../engine/command-output.ts';
import { pathExists } from '../engine/layout.ts';
import { restorePrepareCache } from '../engine/prepare-cache.ts';
import { prunePrepareCache, savePrepareCache } from '../engine/prepare-cache-save.ts';
import { measureReleaseTreeFootprint } from '../engine/release-tree-footprint.ts';
import { batchReleaseBuilds } from '../plan/component-plan.ts';
import { humanBytes } from '../terminal/gibibytes.ts';
import { captureTree } from '../transports/snapshot-tree.ts';
import { holdLocalCheckState, localCheckCacheRoot } from './local-check-cache.ts';
import { runLocalCheckGates } from './local-check-gates.ts';
import { observeLocalIndex } from './local-check-index.ts';

type LocalCheckResult = {
  kind: 'local-check';
  transferable: false;
  trackedChanges: number;
  untrackedFiles: number;
  /** What was staged changed while the check ran; the result is about the snapshot taken at its start. */
  reviewBufferChangedDuringCheck: boolean;
  cache: {
    hit: boolean;
    decision: string;
    installDurationMs: number | null;
    restoreDurationMs: number | null;
  };
  durationMs: number;
  /**
   * What a release of this tree needs free on the node before it starts: the candidate as built
   * here, and the free-space floor the project declares. A node may declare a larger floor in its
   * own profile, which this check cannot read.
   */
  releaseSpace: {
    candidateBytes: number;
    projectFloorBytes: number | null;
    requiredFreeBytes: number;
  };
};

/**
 * The prefix every local check writes its isolated tree under.
 *
 * The tree is a shared clone of the owner, holding the snapshot's objects. It once carried a private install cache as well —
 * 4.0 GB from one abandoned run — and it used to be swept here by an age rule of this module's
 * own. That was a second implementation of something this workspace already
 * had: `acquireRunScratch` sweeps by whether the owning process is still
 * ALIVE, which is the question the age rule was approximating, and it removes
 * the directory on signals as well as on returns. One mechanism, so a fix to
 * it reaches every run rather than the one whose author remembered.
 */
const SCRATCH_PREFIX = 'devkit-local-check';

/** Formats the local-check release space line using MiB for small candidates and GiB from 0.1 GiB up. */
export function formatReleaseSpaceLine(releaseSpace: {
  candidateBytes: number;
  projectFloorBytes: number | null;
  requiredFreeBytes: number;
}): string {
  const { candidateBytes, projectFloorBytes, requiredFreeBytes } = releaseSpace;
  return `→ release space: the candidate takes about ${humanBytes(candidateBytes)}${projectFloorBytes === null ? '' : ` and the project keeps ${humanBytes(projectFloorBytes)} free`}; have at least ${humanBytes(requiredFreeBytes)} free on the node before releasing, more if the node's profile declares a larger floor`;
}

/**
 * Exercise current owner bytes in an isolated dependency tree. This function
 * has deliberately no ReleaseOptions: production identity, transport and
 * mutation capabilities are outside its type boundary.
 */
export async function runLocalReleaseCheck(input: {
  project: RepositoryReleaseProject;
  projectRoot: string;
  /** Tests may isolate cache state; consumer CLI never supplies this. */
  localStateRoot?: string;
  /** The machine whose origin profile decides where a clone's archive comes from; this machine by default. */
  profileInput?: Parameters<typeof restoreDevkitArchive>[0]['profileInput'];
  signal?: AbortSignal;
  /**
   * `node`: build in the frame the node declares for releases, when this process can open it.
   * Only `release:check` asks for it; a library or test call builds unbounded, as before.
   */
  buildFrame?: 'node';
}): Promise<LocalCheckResult> {
  await assertNoConsumerDevDeliveryForRelease(input.projectRoot);
  const localStateRoot =
    input.localStateRoot ?? path.join(localCheckCacheRoot(), input.project.id);
  const held = { ...input, localStateRoot };
  /* Held for the whole check, so a retention pass never takes the state root from under it. */
  const observed = await holdLocalCheckState(
    localStateRoot,
    () =>
      observeLocalIndex(input.projectRoot, () =>
        runLocalBuildResourceCheck(
          () =>
            input.buildFrame === 'node'
              ? withLocalBuildFrame(input.signal, () => checkLocalCandidate(held))
              : checkLocalCandidate(held),
          { signal: input.signal },
        ),
      ),
    input.signal,
  );
  const result: LocalCheckResult = {
    ...observed.value,
    reviewBufferChangedDuringCheck: observed.changed,
  };
  operatorLine(
    `✓ local release check: tracked=${result.trackedChanges} untracked=${result.untrackedFiles} cache=${result.cache.decision}${result.cache.decision === 'not-configured' ? ' (the declaration names no prepareCache)' : ''}`,
  );
  if (result.reviewBufferChangedDuringCheck)
    operatorLine(
      '⚠ what is staged changed while the check ran; this result is about the working tree as it was when the check began',
    );
  if (result.untrackedFiles > 0)
    operatorLine(
      `⚠ green includes ${result.untrackedFiles} untracked file(s); these bytes are not published`,
    );
  operatorLine(JSON.stringify(result));
  return result;
}

async function checkLocalCandidate(
  input: Parameters<typeof runLocalReleaseCheck>[0],
): Promise<LocalCheckResult> {
  const startedAt = Date.now();
  const ownerRoot = path.resolve(input.projectRoot);
  const scratchRun = await acquireRunScratch({
    prefix: SCRATCH_PREFIX,
    onSweep: (swept) => operatorLine(`→ ${describeSweptRunScratch(swept)}`),
  });
  const scratch = scratchRun.root;
  const candidate = path.join(scratch, 'candidate');
  const indexFile = path.join(scratch, 'capture.index');
  /*
   * The snapshot's objects go into the candidate's own store, which borrows the owner's through
   * its alternates: a commit per check written into the owner's store is unreachable the moment the
   * check ends, and a repository checked often holds more of them than `gc.auto` tolerates while
   * every one is still younger than `gc.pruneExpire`, so git's own cleanup stops. The scratch
   * removal takes them away with the candidate.
   */
  const gitEnvironment = {
    GIT_INDEX_FILE: indexFile,
    GIT_OBJECT_DIRECTORY: path.join(candidate, '.git', 'objects'),
  };
  let trackedChanges = 0;
  let untrackedFiles = 0;
  let dirty = false;
  let primaryFailure: unknown;
  let cleanupFailure: Error | null = null;
  let completed: LocalCheckResult | null = null;
  const runProgress = await openRunProgress({
    kind: 'gate',
    label: 'release-check',
    project: input.project.id,
    cwd: ownerRoot,
    steps: [
      { name: 'prepare', wave: 1 },
      { name: 'gates', wave: 2 },
      { name: 'builds', wave: 3 },
    ],
  });
  let activePhase: 'prepare' | 'gates' | 'builds' = 'prepare';
  try {
    await runProgress.startStep('prepare');
    await runStageCommand({
      command: 'git',
      args: ['clone', '--shared', '--no-checkout', '--quiet', ownerRoot, candidate],
      cwd: scratch,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['read-tree', 'HEAD'],
      cwd: ownerRoot,
      env: gitEnvironment,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const status = (
      await runStageCommand({
        command: 'git',
        args: ['status', '--porcelain=v1', '--untracked-files=all'],
        cwd: ownerRoot,
        env: gitEnvironment,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout
      .split('\n')
      .filter(Boolean);
    trackedChanges = status.filter((line) => !line.startsWith('?? ')).length;
    untrackedFiles = status.filter((line) => line.startsWith('?? ')).length;
    dirty = trackedChanges + untrackedFiles > 0;
    operatorLine(
      `→ local source: tracked=${trackedChanges} untracked=${untrackedFiles} dirty=${dirty}`,
    );
    const sourceTree = await captureTree(ownerRoot, gitEnvironment, 'git');
    const head = (
      await runStageCommand({
        command: 'git',
        args: ['rev-parse', 'HEAD'],
        cwd: ownerRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout;
    const commit = (
      await runStageCommand({
        command: 'git',
        args: ['commit-tree', sourceTree, '-p', head],
        cwd: ownerRoot,
        env: {
          ...gitEnvironment,
          GIT_AUTHOR_NAME: 'DevKit local check',
          GIT_AUTHOR_EMAIL: 'local-check@invalid',
          GIT_COMMITTER_NAME: 'DevKit local check',
          GIT_COMMITTER_EMAIL: 'local-check@invalid',
        },
        stdin: 'ephemeral local check\n',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout;
    await runStageCommand({
      command: 'git',
      args: ['checkout', '--detach', '--quiet', commit],
      cwd: candidate,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await linkOwnerLocalEnvironment(input.project, ownerRoot, candidate);
    await restoreDevkitArchive({
      root: candidate,
      clonedFrom: ownerRoot,
      ...(input.profileInput === undefined ? {} : { profileInput: input.profileInput }),
    });

    const localStateRoot =
      input.localStateRoot ?? path.join(localCheckCacheRoot(), input.project.id);
    await mkdirExactMode(localStateRoot, { mode: 0o750, recursive: true });
    const commandEnvironment = {
      ...getReleaseEnvironment(input.project, {
        sha: commit,
        releaseRoot: candidate,
        stateRoot: localStateRoot,
      }),
      ...runProgress.childEnvironment(),
      /*
       * The machine's own Bun cache, not a private one under the scratch root.
       * Bun's cache is keyed by package and integrity, and the install is
       * frozen against the lockfile, so a shared cache changes nothing the
       * check proves — while a private one downloaded every dependency again
       * and held a second copy for the length of the run: 3 GB left behind by
       * one killed run on a host with single-digit gigabytes free.
       */
      BUN_CONFIG_NO_INSTALL: 'true',
    };
    await input.project.runtime.assertCurrent(candidate);
    /* The bench's install, so the prepare cache is keyed by what was actually installed. */
    const bench = sourceBenchProject(input.project);
    const prepareCache = await restorePrepareCache({
      project: bench,
      releaseRoot: candidate,
      stateRoot: localStateRoot,
    });
    let installDurationMs: number | null = null;
    if (!prepareCache.hit) {
      const installStartedAt = Date.now();
      await runDisposableInstall(
        {
          ...resolveReleaseCommand(candidate, bench.commands.install),
          env: commandEnvironment,
          preserveFailureOutput: true,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        },
        candidate,
        { operatorCache: {} },
      );
      installDurationMs = Date.now() - installStartedAt;
      const installMutation = (
        await runStageCommand({
          command: 'git',
          args: ['status', '--porcelain=v1', '--untracked-files=all'],
          cwd: candidate,
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
        })
      ).stdout;
      if (installMutation) {
        throw new Error(
          `Exact install changed captured source/lock inputs:\n${installMutation}`,
        );
      }
    }

    if (input.project.commands.generate) {
      await runStageCommand({
        ...resolveReleaseCommand(candidate, input.project.commands.generate),
        env: commandEnvironment,
        disableBunAutoInstall: true,
        preserveFailureOutput: true,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
    }
    if (!prepareCache.hit && input.project.prepareCache) {
      await savePrepareCache({
        project: bench,
        releaseRoot: candidate,
        stateRoot: localStateRoot,
        key: prepareCache.key,
        coldPreparationDurationMs: installDurationMs ?? 0,
        priorEvidence: prepareCache.evidence,
      });
    }
    await runProgress.finishStep('prepare', 'passed');
    activePhase = 'gates';
    await runProgress.startStep('gates');
    await runLocalCheckGates({
      project: input.project,
      ownerRoot,
      candidate,
      head,
      dirty: dirty ? { trackedChanges, untrackedFiles } : null,
      localStateRoot,
      env: commandEnvironment,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    await runProgress.finishStep('gates', 'passed');
    activePhase = 'builds';
    await runProgress.startStep('builds');
    await runAllReleaseBuilds(input.project, candidate, commandEnvironment);
    await runProgress.finishStep('builds', 'passed');
    await prunePrepareCache({ project: bench, stateRoot: localStateRoot });
    const candidateBytes = (await measureReleaseTreeFootprint(candidate)).bytes;
    const projectFloorBytes = input.project.retention?.minimumStartFreeBytes ?? null;
    const releaseSpace = {
      candidateBytes,
      projectFloorBytes,
      requiredFreeBytes: candidateBytes + (projectFloorBytes ?? 0),
    };
    operatorLine(formatReleaseSpaceLine(releaseSpace));
    const result: LocalCheckResult = {
      kind: 'local-check',
      transferable: false,
      trackedChanges,
      untrackedFiles,
      reviewBufferChangedDuringCheck: false,
      cache: {
        hit: prepareCache.hit,
        decision: prepareCache.evidence?.decision ?? 'not-configured',
        installDurationMs,
        restoreDurationMs:
          prepareCache.evidence?.operations.find(
            (operation) => operation.id === 'restore',
          )?.durationMs ?? null,
      },
      durationMs: Date.now() - startedAt,
      releaseSpace,
    };
    completed = result;
    await runProgress.finish('passed');
  } catch (error) {
    primaryFailure = error;
    await runProgress.finishStep(activePhase, 'failed');
    await runProgress.finish('failed', activePhase);
  } finally {
    /*
     * Reported rather than swallowed, and never in place of the failure that
     * brought the run here: a scratch that will not go is a fact the operator
     * has to act on, and a test failure hidden behind it is a search that
     * cannot succeed.
     */
    cleanupFailure = await scratchRun.release().then(
      () => null,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    if (cleanupFailure) {
      console.error(
        JSON.stringify({
          localCheckCleanup: {
            status: 'failed',
            detail: cleanupFailure.message,
          },
        }),
      );
    }
  }
  if (primaryFailure !== undefined) throw primaryFailure;
  if (cleanupFailure) throw cleanupFailure;
  if (!completed) throw new Error('local-check-finished-without-result');
  return completed;
}

async function linkOwnerLocalEnvironment(
  project: RepositoryReleaseProject,
  ownerRoot: string,
  candidate: string,
): Promise<void> {
  const ownerPath = path.join(ownerRoot, project.environmentLink);
  if (!(await pathExists(ownerPath))) return;
  const target = path.join(candidate, project.environmentLink);
  if (await pathExists(target)) return;
  await mkdir(path.dirname(target), { recursive: true });
  const ownerStat = await lstat(ownerPath);
  const resolvedOwnerPath = ownerStat.isSymbolicLink()
    ? path.resolve(path.dirname(ownerPath), await readlink(ownerPath))
    : ownerPath;
  await symlink(resolvedOwnerPath, target);
}

async function runCommandWave(
  commands: ReleaseCommand[],
  root: string,
  env: Record<string, string>,
  disableBunAutoInstall = true,
): Promise<void> {
  const outcomes = await inWaves(
    commands,
    declaredStageConcurrency(),
    async (command): Promise<PromiseSettledResult<void>> => {
      try {
        await runStageCommand({
          ...resolveReleaseCommand(root, command),
          env,
          disableBunAutoInstall,
          preserveFailureOutput: true,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        });
        return { status: 'fulfilled', value: undefined };
      } catch (reason) {
        return { status: 'rejected', reason };
      }
    },
  );
  const failures = outcomes.flatMap((outcome) =>
    outcome.status === 'rejected' ? [outcome.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Command wave failed');
}

async function runAllReleaseBuilds(
  project: RepositoryReleaseProject,
  root: string,
  env: Record<string, string>,
): Promise<void> {
  const definitions = project.componentCommands?.builds;
  const batches = definitions
    ? batchReleaseBuilds(Object.keys(definitions), definitions).map((batch) =>
        batch.map((id) => {
          const command = definitions[id];
          if (!command) throw new Error(`Build command is unavailable: ${id}`);
          return command;
        }),
      )
    : [[project.commands.build]];
  for (const batch of batches) await runCommandWave(batch, root, env);
  if (batches.length > 0 && project.commands.postBuild) {
    await runCommandWave([project.commands.postBuild], root, env);
  }
}
