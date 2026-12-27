import { createHash } from 'node:crypto';
import { copyFile, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ManagedFileError } from 'stitchkit/files';
import { NativeCommandError } from 'stitchkit/process';
import {
  ambientEnvironmentWithoutInspector,
  runFiniteCommand,
  signalExitStatus,
} from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { syncDirectory } from '../../../src/sync-directory.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { parseCorrelatedReleaseInvocationPointer } from '../engine/attempt.ts';
import { ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { writeArtifactChecksums } from './checksums.ts';
import {
  LauncherContextSchema,
  type LauncherEvidence,
  LauncherEvidenceSchema,
  type LauncherObservation,
  LauncherObservationSchema,
  launcherEvidenceRoot,
} from './launcher-evidence.ts';
import {
  launcherProcessIdentity,
  readLauncherJson,
  readLauncherPhase,
  writeLauncherEvidence,
} from './launcher-evidence-storage.ts';
import {
  LauncherProgressCursorSchema,
  readLauncherProgress,
} from './launcher-progress.ts';
import {
  LAUNCHER_REFUSAL_FILE,
  LAUNCHER_REFUSAL_FILE_ENVIRONMENT,
  readLauncherRefusal,
} from './launcher-refusal.ts';

export async function acceptLauncher(
  artifactRoot: string,
  invocationId: string,
  sha: string,
): Promise<string> {
  ReleaseInvocationIdSchema.parse(invocationId);
  GitShaSchema.parse(sha);
  if ((await readFile(path.join(artifactRoot, 'release-sha'), 'utf8')).trim() !== sha)
    throw new Error('launcher-source-mismatch');
  const context = LauncherContextSchema.parse(
    await readLauncherJson(path.join(artifactRoot, 'release-launcher-context.json')),
  );
  const root = launcherEvidenceRoot(context.runtimeRoot, invocationId);
  await mkdirExactMode(path.dirname(root), { mode: 0o750, recursive: true });
  // Exclusive admission refuses a second launch with the same invocation ID.
  await mkdirExactMode(root, { mode: 0o750, recursive: false });
  // load-on-demand: only `accept` retains runtime artifacts; `observe` and `run` never load the bundler/packaging closure.
  const { retainRuntimeProgram, runtimeArtifactFiles } = await loadOnDemand(
    () => import('../runtime/artifact.ts'),
  );
  await retainRuntimeProgram({
    source: artifactRoot,
    root,
    entry: 'release-launcher-guardian.js',
    retainedEntry: 'observer.js',
  });
  await copyFile(
    path.join(artifactRoot, 'release-launcher-context.json'),
    path.join(root, 'context.json'),
  );
  const runtimeFiles = await runtimeArtifactFiles(root);
  await writeArtifactChecksums(root, [...runtimeFiles, 'context.json']);
  await Promise.all(
    [...runtimeFiles, 'context.json', 'checksums.sha256'].map(async (file) => {
      const handle = await open(path.join(root, file), 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }),
  );
  await syncDirectory(path.dirname(root));
  const now = new Date().toISOString();
  await writeLauncherEvidence(root, {
    schema: 'release-launcher-evidence/v1',
    invocationId,
    sha,
    state: 'accepted',
    acceptedAt: now,
    updatedAt: now,
    pid: null,
    processIdentity: null,
    exitCode: null,
    phase: 'accepted',
    diagnosticRef: `lla1_${invocationId}`,
    stderrBytes: 0,
    stderrComplete: false,
    stderrSha256: null,
  });
  return root;
}

async function correlatedEvidence(
  root: string,
  invocationId: string,
  sha: string,
): Promise<LauncherEvidence> {
  const record = LauncherEvidenceSchema.parse(
    await readLauncherJson(path.join(root, 'evidence.json')),
  );
  if (record.invocationId !== invocationId || record.sha !== sha)
    throw new Error('launcher-correlation-mismatch');
  return record;
}

export async function observeLauncher(
  root: string,
  invocationId: string,
  sha: string,
  readIdentity: (pid: number) => Promise<string | null> = launcherProcessIdentity,
  progressFrom = 0,
): Promise<LauncherObservation> {
  const launcher = await correlatedEvidence(root, invocationId, sha);
  const context = LauncherContextSchema.parse(
    await readLauncherJson(path.join(root, 'context.json')),
  );
  if (launcherEvidenceRoot(context.runtimeRoot, invocationId) !== root)
    throw new Error('launcher-root-mismatch');
  let engine: LauncherObservation['engine'] = null;
  let progress: LauncherObservation['progress'] = null;
  let pointerRaw: unknown;
  try {
    pointerRaw = await readLauncherJson(
      path.join(context.runtimeRoot, 'state/runtime/invocations', `${invocationId}.json`),
    );
  } catch (error) {
    if (!(error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND'))
      throw error;
  }
  if (pointerRaw !== undefined) {
    const pointer = parseCorrelatedReleaseInvocationPointer(pointerRaw, {
      invocationId,
      sha,
    });
    const attempt = ReleaseAttemptSchema.parse(
      await readLauncherJson(
        path.join(context.runtimeRoot, 'state/runtime/attempts', pointer.attemptFile),
        4 * 1024 * 1024,
      ),
    );
    if (
      attempt.invocationId !== invocationId ||
      attempt.sha !== sha ||
      attempt.attemptId !== pointer.attemptId
    )
      throw new Error('launcher-attempt-correlation-mismatch');
    engine = {
      state:
        attempt.finishedAt === null || attempt.status === 'running'
          ? 'running'
          : attempt.status === 'verified'
            ? 'verified'
            : 'failed',
      stage: attempt.stage,
      ...(attempt.status === 'failed' && attempt.failureDetail
        ? { failureDetail: attempt.failureDetail.slice(0, 4096) }
        : {}),
      ...(attempt.finishedAt ? { finishedAt: attempt.finishedAt } : {}),
    };
    progress = await readLauncherProgress(
      path.join(context.runtimeRoot, 'state/runtime/attempts', pointer.logFile),
      progressFrom,
    );
  }
  const phase =
    launcher.state === 'terminal' || launcher.state === 'accepted'
      ? launcher.phase
      : await readLauncherPhase(root);
  const alive =
    launcher.pid !== null &&
    launcher.processIdentity !== null &&
    (await readIdentity(launcher.pid)) === launcher.processIdentity;
  if (!alive && launcher.state === 'launcher-starting') {
    // The guardian can publish terminal and exit between the first file read
    // and the /proc probe. Re-read after observed death before declaring loss;
    // refresh the engine projection too, which may have completed in that gap.
    const latest = await correlatedEvidence(root, invocationId, sha);
    if (latest.state === 'terminal')
      return observeLauncher(root, invocationId, sha, readIdentity, progressFrom);
  }
  return LauncherObservationSchema.parse({
    schema: 'release-launcher-observation/v1',
    launcher: { ...launcher, phase },
    alive,
    engine,
    progress,
    observedAt: new Date().toISOString(),
  });
}

/**
 * File a refusal the engine never got to record, without letting the filing fail the launch.
 *
 * The terminal evidence is already durable when this runs, so the caller's
 * verdict does not depend on it; a filing that cannot be made is one line in
 * the unit's journal rather than a second failure.
 */
async function fileRefusal(
  root: string,
  evidence: LauncherEvidence,
  observationStateRoot: string | null,
): Promise<void> {
  try {
    const context = LauncherContextSchema.parse(
      await readLauncherJson(path.join(root, 'context.json')),
    );
    // load-on-demand: only non-zero exits and `reject` file pre-admission failures; green `run`, `accept` and `observe` never load engine layout or journal writers.
    const { recordPreAdmissionFailure } = await loadOnDemand(
      () => import('./launcher-pre-admission.ts'),
    );
    await recordPreAdmissionFailure({
      runtimeRoot: context.runtimeRoot,
      launcher: evidence,
      observation: context.observation ?? null,
      observationStateRoot,
      launcherRoot: root,
    });
  } catch (cause) {
    console.error('launcher-pre-admission-record-unavailable', cause);
  }
}

/** How long a stderr holder that outlived the launcher may keep the terminal evidence waiting. */
const STDERR_DRAIN_MS = 1000;

/** The longest grace a stop may give before KILL (one hour): the launcher is never killed while the guardian lives. */
const LAUNCHER_STOP_GRACE_MS = 3_600_000;

export async function runGuardedLauncher(
  root: string,
  invocationId: string,
  sha: string,
  argv: string[],
  options: { observationStateRoot?: string | null } = {},
): Promise<number> {
  const initial = await correlatedEvidence(root, invocationId, sha);
  if (initial.state !== 'accepted') throw new Error('launcher-already-started');
  await claimLauncher(root);
  const evidence: LauncherEvidence = {
    ...initial,
    state: 'launcher-starting',
    phase: 'starting',
    pid: process.pid,
    processIdentity: await launcherProcessIdentity(process.pid),
    updatedAt: new Date().toISOString(),
  };
  await writeLauncherEvidence(root, evidence);
  let exitCode: number | null = 127;
  let stderrBytes = 0;
  let stderrComplete = false;
  let stderrTail = Buffer.alloc(0);
  let terminated = false;
  let leaderSignal: string | null = null;
  const digest = createHash('sha256');
  try {
    /*
     * The guardian supervises the release launcher for as long as it runs, and records
     * more than its exit: whether its stderr drained, and a SIGTERM forwarded to the
     * launcher alone. The launcher's leader gets TERM and no KILL for as long as the
     * guardian lives; its exit status is read when it settles, before the pipes drain.
     */
    const [executable, ...args] = argv;
    if (!executable) throw new Error('launcher-argv-empty');
    const lifetime = new AbortController();
    const forwardTermination = () => {
      terminated = true;
      lifetime.abort(new Error('launcher-guardian-terminated'));
    };
    process.on('SIGTERM', forwardTermination);
    try {
      const failure = await runFiniteCommand({
        argv: [executable, ...args],
        environment: ambientEnvironmentWithoutInspector({
          DEVKIT_RELEASE_LAUNCHER_PHASE_FILE: path.join(root, 'phase.json'),
          [LAUNCHER_REFUSAL_FILE_ENVIRONMENT]: path.join(root, LAUNCHER_REFUSAL_FILE),
        }),
        // The launcher starts the release engine's own helpers; the lease accounts for them.
        descendants: {
          leave:
            'the release engine and its helpers outlive the launcher shell that starts them',
        },
        output: {
          stream: (bytes, channel) => {
            if (channel !== 'stderr') return;
            stderrBytes += bytes.byteLength;
            digest.update(bytes);
            // Retain only a private diagnostic tail, never arbitrary output in the read contract.
            stderrTail = Buffer.concat([stderrTail, bytes.subarray(-16_384)]).subarray(
              -16_384,
            );
          },
        },
        signal: lifetime.signal,
        stop: { target: 'leader', signal: 'SIGTERM', graceMs: LAUNCHER_STOP_GRACE_MS },
        // A descendant holding stderr cannot keep terminal evidence hostage.
        drainTimeoutMs: STDERR_DRAIN_MS,
        onLeaderSettled: (event) => {
          // A leader that never started has no status and keeps 127; one that exited or was
          // stopped reports what the kernel said, including the signal that ended it.
          if (event.kind === 'error') return;
          exitCode = event.exitCode;
          leaderSignal = event.signal;
        },
      }).then(
        () => null,
        (error: unknown) => error,
      );
      stderrComplete = failure === null;
      const drainExpired =
        failure instanceof NativeCommandError && failure.code === 'COMMAND_CLEANUP';
      if (failure !== null && !terminated && !drainExpired) throw failure;
    } finally {
      process.off('SIGTERM', forwardTermination);
    }
  } finally {
    const tailFile = await open(path.join(root, 'stderr-tail.log'), 'wx', 0o600);
    try {
      await tailFile.writeFile(stderrTail);
      await tailFile.sync();
    } finally {
      await tailFile.close();
    }
    // Diagnostics are typed stage/status and byte fingerprints, never arbitrary runner text.
    const terminal: LauncherEvidence = {
      ...evidence,
      state: 'terminal',
      phase: await readLauncherPhase(root),
      exitCode,
      stderrBytes,
      stderrComplete,
      stderrSha256: digest.digest('hex'),
      refusal: exitCode === 0 ? null : await readLauncherRefusal(root),
      updatedAt: new Date().toISOString(),
    };
    await writeLauncherEvidence(root, terminal);
    if (exitCode !== 0)
      await fileRefusal(root, terminal, options.observationStateRoot ?? null);
  }
  return exitCode ?? signalExitStatus(terminated ? 'SIGTERM' : leaderSignal);
}

async function claimLauncher(root: string): Promise<void> {
  // Persistent exclusive claim fences both duplicate starts and dispatch rejection.
  const claim = await open(path.join(root, 'execution.claim'), 'wx', 0o600);
  try {
    await claim.sync();
  } finally {
    await claim.close();
  }
}

async function main(): Promise<void> {
  const [command, id, sha, ...argv] = Bun.argv.slice(2);
  const invocationId = ReleaseInvocationIdSchema.parse(id);
  const exactSha = GitShaSchema.parse(sha);
  const root = import.meta.dir;
  /* Only a node lists sources for its observers; a workstation run registers nothing. */
  const resolveObservationStateRoot = async (): Promise<string | null> => {
    const paths = hostAppsPlatformPaths({});
    return (await Bun.file(paths.profileFile).exists())
      ? paths.observationStateRoot
      : null;
  };
  if (command === 'accept')
    console.log(await acceptLauncher(root, invocationId, exactSha));
  else if (command === 'observe') {
    /* `observe <id> <sha> [cursor]`: the cursor is the stage log offset the operator already read. */
    const from = LauncherProgressCursorSchema.parse(argv[0] ?? 0);
    console.log(
      JSON.stringify(
        await observeLauncher(
          root,
          invocationId,
          exactSha,
          launcherProcessIdentity,
          from,
        ),
      ),
    );
  } else if (command === 'run')
    process.exitCode = await runGuardedLauncher(root, invocationId, exactSha, argv, {
      observationStateRoot: await resolveObservationStateRoot(),
    });
  else if (command === 'launchd') {
    /* `launchd <id> <sha> <home> <bun> <argv…>`: the macOS owner of a detached release. */
    // load-on-demand: macOS launchd dispatch only; Linux releases and every `accept`/`observe`/`run` call skip launchd plist machinery.
    const { launchdJobArguments, submitLaunchdRelease } = await loadOnDemand(
      () => import('./launcher-launchd.ts'),
    );
    const { home, bun, job } = launchdJobArguments(argv);
    await submitLaunchdRelease({ root, invocationId, home, bun, argv: job });
  } else if (command === 'reject') {
    const evidence = await correlatedEvidence(root, invocationId, exactSha);
    if (evidence.state !== 'accepted') throw new Error('launcher-already-started');
    await claimLauncher(root);
    const terminal: LauncherEvidence = {
      ...evidence,
      state: 'terminal',
      exitCode: 1,
      updatedAt: new Date().toISOString(),
    };
    await writeLauncherEvidence(root, terminal);
    await fileRefusal(root, terminal, await resolveObservationStateRoot());
  } else throw new Error('unsupported-launcher-operation');
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error('launcher-evidence-unavailable');
    /* A refusal of the launchd owner names its cause: the launcher shows this line to the operator. */
    if (Bun.argv[2] === 'launchd' && error instanceof Error) console.error(error.message);
    process.exitCode = 1;
  });
}
