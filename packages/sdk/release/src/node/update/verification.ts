import { readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sleepAbortable } from '../../../../src/abortable-sleep.ts';
import { CodedError } from '../../../../src/coded-error.ts';
import { commandText, runFiniteCommand } from '../../../../src/command.ts';
import { overranCommandBound } from '../../../../src/command-error.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { compareSemanticVersions } from '../../../../src/semantic-version.ts';
import { HostAppsSnapshotSchema } from '../../host-apps/contract.ts';
import { readRuntimeOwnerLaunchAgent } from '../../host-apps/launchd.ts';
import { isDevkitBundleLauncher } from '../../host-apps/macos-bundle/paths.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { proveCatalogReader } from '../../read-only/catalog-reader-compatibility.ts';
import {
  NodeExportInventorySchema,
  readNodeExportInventory,
} from '../commands/export-inventory.ts';
import { type NodeUpdateProof, NodeUpdateProofSchema } from './contract.ts';
import { readDarwinParentPid } from './process-table.ts';
import { NodeUpdateRefusal, type NodeUpdateRefusalCode } from './refusal.ts';

/**
 * What the updater reads of a candidate's `apps list --json`: its plane, freshness and outcome. The rows
 * are the candidate's to shape and are not judged here, so a row field a later generation adds does
 * not refuse the update of a node whose updater is a generation older.
 */
const CandidateSnapshotSchema = HostAppsSnapshotSchema.pick({
  schema: true,
  outcome: true,
  errors: true,
  nodePlane: true,
  engineFreshness: true,
}).loose();

export function nodeUpdateChildEnvironment(input: {
  targetRoot: string;
  homeDirectory?: string;
  runtime?: string;
  env?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> {
  const sourceEnv = input.env ?? Bun.env;
  const xpcServiceName = sourceEnv.XPC_SERVICE_NAME;
  const signingIdentity = sourceEnv.DEVKIT_SIGNING_IDENTITY;
  return {
    PATH: [
      input.runtime ? path.dirname(input.runtime) : '',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ]
      .filter(Boolean)
      .join(path.delimiter),
    DEVKIT_NODE_ROOT: path.resolve(input.targetRoot),
    ...(input.homeDirectory ? { HOME: input.homeDirectory } : {}),
    ...(xpcServiceName ? { XPC_SERVICE_NAME: xpcServiceName } : {}),
    ...(signingIdentity !== undefined
      ? { DEVKIT_SIGNING_IDENTITY: signingIdentity }
      : {}),
  };
}

/** How a command that did not succeed ended, as a machine word a result may carry. */
export function commandEndQualifier(outcome: {
  exitCode: number | null;
  signal: string | null;
}): string {
  return outcome.exitCode === null
    ? `signal-${(outcome.signal ?? 'unknown').toLowerCase()}`
    : `exit-${outcome.exitCode}`;
}

/**
 * A command of the installed generation that outlived its deadline: the step as its code, the
 * command and the deadline as its text. It stands in place of the bound error it was made from,
 * which said only that a deadline passed, so that the innermost code an installer reports for
 * this failure is the step and not the word `timeout`.
 */
export class CandidateStepTimedOut extends CodedError<string> {
  constructor(step: string, command: string[], timeoutMs: number) {
    super(
      `${step}-timeout`,
      `${command.join(' ')} did not finish within ${timeoutMs / 1000} s`,
    );
  }
}

/** The bound of one `exports --json` call of the installed generation (30 s tolerates sustained host load). */
const EXPORTS_READ_TIMEOUT_MS = 30_000;
/** The bound of one `--version` call of the installed generation (30 s tolerates sustained host load). */
const VERSION_READ_TIMEOUT_MS = 30_000;
/** The bound of one `list --json` snapshot read of the installed generation (30 s tolerates sustained host load). */
const SNAPSHOT_READ_TIMEOUT_MS = 30_000;
/**
 * How long a retryable snapshot read is asked again before the candidate is refused. A machine with a
 * load of ten runs per core gave the resident no answer in 30 s and a second one a minute later.
 */
const SNAPSHOT_RETRY_WINDOW_MS = 90_000;
/**
 * The bounds the resident proof runs under after its window: one socket answer as
 * `proveCatalogReader` bounds it, one `launchctl print` and one `readDarwinParentPid` on macOS.
 */
const RESIDENT_ANSWER_MS = 2_000;
const RESIDENT_OWNER_READ_MS = 5_000;
const RESIDENT_PARENT_READ_MS = 5_000;

/**
 * One command of the installed generation, run inside its own deadline. Three of them run here
 * one after another with three deadlines, and a bare `command-timeout-exceeded` named none: a
 * command that outlives its deadline refuses the candidate under the code of its step with the
 * word `<step>-timeout`, which a result carries, and the node's record names the command.
 */
async function runCandidateStep(
  step: { code: NodeUpdateRefusalCode; name: string },
  command: Parameters<typeof runFiniteCommand>[0] & { timeoutMs: number },
  run: typeof runFiniteCommand,
) {
  try {
    return await run(command);
  } catch (error) {
    if (!overranCommandBound(error, 'timeout')) throw error;
    const cause = new CandidateStepTimedOut(
      step.name,
      [path.basename(command.argv[0] ?? ''), ...command.argv.slice(1)],
      command.timeoutMs,
    );
    throw new NodeUpdateRefusal(step.code, { qualifier: cause.code, cause });
  }
}

/** What `apps --json` says about a call that failed, from the error envelope on its stderr. */
const CliFailureSchema = z.object({
  error: z.string(),
  retryable: z.boolean().optional(),
});

type CandidateRead = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
};

/**
 * The candidate's snapshot, read through the resident the update started seconds ago. On a slow
 * node that resident answers its first snapshots after the read deadline, so a read the
 * candidate itself calls retryable is repeated within `windowMs`; any other failure, and the
 * last one, refuse the candidate with how the read ended and the error it named.
 */
export async function readCandidateSnapshot(input: {
  read: () => Promise<CandidateRead>;
  windowMs?: number;
  pauseMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}): Promise<string> {
  const windowMs = input.windowMs ?? SNAPSHOT_RETRY_WINDOW_MS;
  const pauseMs = input.pauseMs ?? 2_000;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => sleepAbortable(ms, input.signal));
  const deadline = now() + windowMs;
  for (;;) {
    input.signal?.throwIfAborted();
    const outcome = await input.read();
    if (outcome.exitCode === 0) return outcome.stdout;
    const failure = CliFailureSchema.safeParse(
      parseJsonOrNull(outcome.stderr.trim().split('\n').at(-1) ?? ''),
    );
    const named = failure.success ? failure.data : null;
    if (named?.retryable !== true || now() + pauseMs >= deadline)
      throw new NodeUpdateRefusal('candidate-read-failed', {
        qualifier: [
          commandEndQualifier(outcome),
          ...(named ? [named.error.toLowerCase().replaceAll('_', '-')] : []),
        ].join('-'),
      });
    await sleep(pauseMs);
  }
}

/**
 * What the candidate's plane said about itself when it was not the candidate: both versions it
 * read, in the machine words a refusal qualifier carries (`absent` when one was not there).
 */
export function planeMismatchQualifier(observed: {
  plane: string | null;
  freshness: string | null;
}): string {
  const word = (version: string | null) =>
    version === null ? 'absent' : version.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-');
  return `plane-${word(observed.plane)}-freshness-${word(observed.freshness)}`;
}

/**
 * The commands the installed generation exports, as that generation reports them. The updater
 * running this check may be the previous generation, whose own list names a command the candidate
 * removed or lacks one it added; the candidate is the authority on its own surface. A candidate
 * older than the `exports` read (0.242.1) has its surface read against this process's list, as
 * before; one that has the read must answer it.
 */
export const FIRST_CANDIDATE_REPORTING_EXPORTS = '0.242.1';

async function candidateExports(
  input: {
    paths: ReturnType<typeof hostAppsPlatformPaths>;
    version: string;
    signal?: AbortSignal;
  },
  env: Record<string, string>,
  run: typeof runFiniteCommand,
) {
  if (compareSemanticVersions(input.version, FIRST_CANDIDATE_REPORTING_EXPORTS) < 0)
    return readNodeExportInventory(input.paths.binRoot);
  const outcome = await runCandidateStep(
    { code: 'candidate-export-mismatch', name: 'exports-read' },
    {
      argv: [input.paths.executable, 'exports', input.paths.binRoot, '--json'],
      environment: { declared: env },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: EXPORTS_READ_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    },
    run,
  );
  if (outcome.exitCode !== 0)
    throw new NodeUpdateRefusal('candidate-export-mismatch', {
      qualifier: `exports-read-exit-${outcome.exitCode ?? 'signal'}`,
    });
  return NodeExportInventorySchema.parse(
    JSON.parse(commandText(outcome, 'stdout', { trim: true })),
  );
}

/**
 * How long a self-verification asks a resident that does not answer before it calls it silent.
 * One answer is bounded by 2 s, and a resident on a busy node answers late, not never: the
 * window keeps a loaded machine from being taken for a broken resident, which matters now that
 * a silent one gets its release installed again.
 */
export const RESIDENT_PROOF_WINDOW_MS = 30_000;

/**
 * The longest a self-verification takes when each of its steps keeps its own bound: the exports
 * and version calls, the snapshot window and the read that may start at its end, the resident
 * window with the answer that may start at its end, and the launchd and `ps` reads after it.
 */
export const NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS =
  EXPORTS_READ_TIMEOUT_MS +
  VERSION_READ_TIMEOUT_MS +
  SNAPSHOT_RETRY_WINDOW_MS +
  SNAPSHOT_READ_TIMEOUT_MS +
  RESIDENT_PROOF_WINDOW_MS +
  RESIDENT_ANSWER_MS +
  RESIDENT_OWNER_READ_MS +
  RESIDENT_PARENT_READ_MS;

/**
 * The resident a node declares answers on its socket as the installed generation.
 *
 * A reader that does not answer, or answers as something else, is refused by name
 * (`resident-reader-unproved`), and so is a service manager that cannot be asked about its job
 * (`resident-owner-unavailable`). Both were plain errors: a node whose reader was silent for
 * thirty hours answered its scheduled check 122 times with the stage alone.
 */
export async function proveInstalledResident(input: {
  paths: Pick<
    ReturnType<typeof hostAppsPlatformPaths>,
    'platform' | 'residentReadSocket'
  >;
  expectedExecutable: string;
  residentPid?: number;
  uid?: number;
  readOwner?: typeof readRuntimeOwnerLaunchAgent;
  readParentPid?: (pid: number, signal?: AbortSignal) => Promise<number | null>;
  prove?: typeof proveCatalogReader;
  windowMs?: number;
  pauseMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}): Promise<void> {
  const prove = input.prove ?? proveCatalogReader;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => sleepAbortable(ms, input.signal));
  const pauseMs = input.pauseMs ?? 1_000;
  const deadline = now() + (input.windowMs ?? RESIDENT_PROOF_WINDOW_MS);
  const directExpectedPid =
    input.paths.platform === 'darwin' ? undefined : input.residentPid;
  let capability: Awaited<ReturnType<typeof proveCatalogReader>>;
  for (;;) {
    input.signal?.throwIfAborted();
    try {
      capability = await prove(
        input.paths.residentReadSocket,
        directExpectedPid,
        undefined,
        input.signal,
      );
      break;
    } catch (cause) {
      if (input.signal?.aborted) throw cause;
      if (now() + pauseMs >= deadline)
        throw new NodeUpdateRefusal('resident-reader-unproved', { cause });
    }
    await sleep(pauseMs);
  }
  input.signal?.throwIfAborted();
  if (input.paths.platform === 'linux') {
    if ((await readlink(`/proc/${capability.pid}/exe`)) !== input.expectedExecutable)
      throw new NodeUpdateRefusal('resident-generation-mismatch');
  } else if (input.paths.platform === 'darwin') {
    const uid = input.uid ?? process.getuid?.();
    if (uid === undefined) throw new NodeUpdateRefusal('resident-owner-unavailable');
    const resident = await (input.readOwner ?? readRuntimeOwnerLaunchAgent)({
      uid,
      ...(input.signal ? { signal: input.signal } : {}),
    }).catch((cause: unknown) => {
      if (input.signal?.aborted) throw cause;
      throw new NodeUpdateRefusal('resident-owner-unavailable', { cause });
    });
    if (
      resident.state !== 'running' ||
      resident.pid === null ||
      resident.program === null ||
      (input.residentPid !== undefined && resident.pid !== input.residentPid)
    )
      throw new NodeUpdateRefusal('resident-generation-mismatch');

    if (isDevkitBundleLauncher(resident.program)) {
      const targetProgram = resident.arguments[1];
      const readParent = input.readParentPid ?? readDarwinParentPid;
      if (
        !targetProgram ||
        (await realpath(targetProgram)) !== input.expectedExecutable ||
        (await readParent(capability.pid, input.signal)) !== resident.pid
      )
        throw new NodeUpdateRefusal('resident-generation-mismatch');
    } else if (
      resident.pid !== capability.pid ||
      (await realpath(resident.program)) !== input.expectedExecutable
    ) {
      throw new NodeUpdateRefusal('resident-generation-mismatch');
    }
  } else throw new NodeUpdateRefusal('resident-platform-unsupported');
}

/** Fresh compiled calls prove the activated bytes independently of the updater process. */
export async function verifyInstalledNodeSurface(input: {
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  targetRoot: string;
  homeDirectory?: string;
  version: string;
  residentPid?: number;
  verifyResident?: (socketPath: string, pid: number) => Promise<void>;
  signal?: AbortSignal;
  /** Runs each command of the candidate; the bounded runner of this package by default. */
  run?: typeof runFiniteCommand;
}): Promise<NodeUpdateProof> {
  const run = input.run ?? runFiniteCommand;
  const expectedExecutable = await realpath(input.paths.executable);
  const env = nodeUpdateChildEnvironment(input);
  const exports = await candidateExports(input, env, run);
  for (const entry of exports.entries) {
    if (
      entry.status !== 'installed' ||
      (await realpath(entry.path)) !== expectedExecutable
    )
      throw new NodeUpdateRefusal('candidate-export-mismatch', {
        qualifier: `${entry.command}-${entry.status}`,
      });
  }
  const version = await runCandidateStep(
    { code: 'candidate-version-mismatch', name: 'version-read' },
    {
      argv: [input.paths.executable, '--version'],
      environment: { declared: env },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4096 } },
      timeoutMs: VERSION_READ_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    },
    run,
  );
  if (
    version.exitCode !== 0 ||
    commandText(version, 'stdout', { trim: true }) !== `apps ${input.version}`
  )
    throw new NodeUpdateRefusal('candidate-version-mismatch');
  const snapshot = await readCandidateSnapshot({
    ...(input.signal ? { signal: input.signal } : {}),
    read: async () => {
      const outcome = await runCandidateStep(
        { code: 'candidate-read-failed', name: 'snapshot-read' },
        {
          argv: [input.paths.executable, 'list', '--json'],
          environment: { declared: env },
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 16 * 1024 ** 2 } },
          timeoutMs: SNAPSHOT_READ_TIMEOUT_MS,
          ...(input.signal ? { signal: input.signal } : {}),
        },
        run,
      );
      return {
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stdout: commandText(outcome, 'stdout', { trim: false }),
        stderr: commandText(outcome, 'stderr', { trim: true }),
      };
    },
  });
  const observed = CandidateSnapshotSchema.parse(JSON.parse(snapshot));
  if (
    observed.nodePlane?.engineVersion !== input.version ||
    observed.engineFreshness?.installedVersion !== input.version
  )
    throw new NodeUpdateRefusal('candidate-plane-mismatch', {
      qualifier: planeMismatchQualifier({
        plane: observed.nodePlane?.engineVersion ?? null,
        freshness: observed.engineFreshness?.installedVersion ?? null,
      }),
    });
  if (observed.nodePlane.residentRead !== null) {
    if (input.residentPid !== undefined && input.verifyResident)
      await input.verifyResident(input.paths.residentReadSocket, input.residentPid);
    else
      await proveInstalledResident({
        paths: input.paths,
        expectedExecutable,
        ...(input.residentPid === undefined ? {} : { residentPid: input.residentPid }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
  }
  return NodeUpdateProofSchema.parse({
    version: input.version,
    planeVersion: observed.nodePlane.engineVersion,
    resident: observed.nodePlane.residentRead ? 'ready' : 'not-declared',
    available:
      observed.engineFreshness?.authorityVersion &&
      observed.engineFreshness.authorityRevision !== null &&
      observed.engineFreshness.authorityReleaseDigest !== null
        ? {
            version: observed.engineFreshness.authorityVersion,
            revision: observed.engineFreshness.authorityRevision,
            releaseDigest: observed.engineFreshness.authorityReleaseDigest,
          }
        : null,
    inventory: { outcome: observed.outcome, errors: observed.errors.length },
  });
}
