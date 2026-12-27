import type { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';
import type { ReleaseAttemptNumber } from '../../../src/release-observability.ts';
import { resolveActorAsync } from '../actor/resolve.ts';
import { ReleasePublicationIdentitySchema } from '../contract/observation.ts';
import { readDeclaredReleaseContent } from '../release/content.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  type ReleaseContent,
} from '../release/content-contract.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import { resolveRunCwd } from '../run/run-cwd.ts';
import { PublicationPlannedStagesSchema } from './observation-contract.ts';
import { assertPublicationProjectMatchesRepository } from './project-id-guard.ts';
import { publicationFailureDetail } from './projection.ts';
import { publisherEnvironment } from './publisher-process.ts';

/**
 * Run a publication stage by stage and write every transition to the ledger.
 *
 * This exists because the writing rules are fragile and shared. The ledger folds
 * a run's state from its LAST transition, so `verified` belongs exactly once, on
 * the last stage — written on an intermediate one it shows the whole release as
 * finished while half of it is still ahead. A stage that completed is shown by
 * the next one starting, a run that stopped is shown by one `failed` and nothing
 * after it, and evidence learned mid-run has to appear on every transition from
 * then on or the finished run points at nothing.
 *
 * None of that is a project's business, and two projects had already written it
 * twice: line for line the same code, differing only in identity and in which
 * evidence flag one of them had learned to pass. A fix in one did not reach the
 * other, and the copies drifted silently. The ledger and `publication-observe`
 * belong to this package, so how they are written belongs here too; a project
 * declares its stages and its identity and nothing else.
 *
 * The identity is this package's own publication identity minus the two fields
 * that say what kind of record it is — a project names a registry and a package,
 * and the schema version and the kind are the ledger's answer, not a project's.
 * It is derived from that schema rather than spelled a third way, so a project
 * and the ledger cannot disagree about what a publication is called.
 */
export { type Actor, ActorSchema, parseActorSpec } from '../../../src/actor.ts';
export {
  type ReleaseAttemptNumber,
  ReleaseAttemptNumberSchema,
  type ReleaseMigrationsAudit,
  ReleaseMigrationsAuditSchema,
  type ReleaseOperationCommand,
  ReleaseOperationCommandSchema,
  type ReleaseOperatorTiming,
  ReleaseOperatorTimingSchema,
  type ReleaseTimingBreakdown,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
export {
  type MuxSessionActorInfo,
  resolveActor,
  resolveActorAsync,
} from '../actor/resolve.ts';

export const PublicationConductorIdentitySchema = ReleasePublicationIdentitySchema.omit({
  schemaVersion: true,
  kind: true,
});
export type PublicationConductorIdentity = z.infer<
  typeof PublicationConductorIdentitySchema
>;

/**
 * One publication in flight.
 *
 * The two evidence fields are mutable on purpose and read at the moment each
 * transition is written: a run learns its CI run and its release URL part way
 * through, and every transition after that carries them. A snapshot taken when
 * the run was declared would leave the finished release pointing at nothing,
 * which is the state the ledger is read to escape.
 */
export type ConductedPublication = {
  /** Capture the owner's declared units at `sha` before the first stage. */
  readonly repositoryRoot?: string;
  /** Working directory (checkout root) the publication is conducted from; defaults to `repositoryRoot` or `process.cwd()`. */
  readonly cwd?: string | null;
  /** Optional `owner/repo` fallback when `repositoryRoot` has no committed `.passport.json`. */
  readonly repositoryId?: string;
  readonly releaseContent?: ReleaseContent;
  readonly releaseIntent?: ReleaseIntentDeclaration;
  readonly actor?: Actor;
  readonly attemptNumber?: ReleaseAttemptNumber;
  readonly identity: PublicationConductorIdentity;
  /** The run id, one per invocation; the ledger keys a run by it. */
  readonly id: string;
  readonly version: string;
  readonly sha: string;
  /** The tag this publication is cut from, when the project cuts one. */
  readonly tag?: string | null;
  /** Exactly the stages this invocation will run, in order. */
  readonly stages: readonly string[];
  /** The run that actually published, once there is one to point at. */
  ciUrl: string | null;
  /** Where the published thing can be seen, once it can. */
  releaseUrl: string | null;
};

export type ConductedTransition = {
  readonly stage: string;
  readonly state: 'running' | 'verified' | 'failed';
  readonly durationMs: number | null;
  /** Stable transition discriminator within a stage (for example `'stage-completed'`). */
  readonly transitionKey?: string;
  /** Why a failed stage failed, bounded as the journal bounds it. */
  readonly detail?: string;
};

/** `null` when the transition was recorded, otherwise why it was not. */
export type PublicationConductorJournal = (
  publication: ConductedPublication,
  transition: ConductedTransition,
) => Promise<string | null>;

export type ConductedStage = { readonly name: string; readonly run: () => Promise<void> };

export type ConductedOutcome = {
  state: 'verified' | 'failed';
  /** The stage that stopped the run, or `null` when none did. */
  failedStage: string | null;
  /**
   * How many transitions the journal refused.
   *
   * Counted and returned rather than thrown: a release is not made to fail by
   * its own observer. But a run the ledger lost is invisible, so a refusal is
   * never silent either.
   */
  journalFailures: number;
  durations: Record<string, number>;
};

/**
 * The arguments one transition is written with.
 *
 * Separate from the spawning so a caller can see what would be written, and so
 * the flags are provable without a child process.
 */
function explicitPublicationCwd(
  publication: Pick<ConductedPublication, 'cwd' | 'repositoryRoot'>,
): string | null {
  if (publication.cwd === null) return null;
  if (publication.cwd !== undefined) return resolveRunCwd(publication.cwd);
  if (publication.repositoryRoot !== undefined)
    return resolveRunCwd(publication.repositoryRoot);
  return null;
}

export function publicationObserveArgv(
  publication: ConductedPublication,
  transition: ConductedTransition,
  command = 'publication-observe',
): string[] {
  const cwd = explicitPublicationCwd(publication);
  return [
    command,
    '--project',
    publication.identity.projectId,
    '--registry',
    publication.identity.registry,
    '--package',
    publication.identity.packageName,
    '--version',
    publication.version,
    ...(publication.tag === undefined || publication.tag === null
      ? []
      : ['--tag', publication.tag]),
    '--sha',
    publication.sha,
    '--run',
    publication.id,
    '--stages',
    publication.stages.join(','),
    ...(publication.releaseContent === undefined
      ? []
      : ['--release-content', JSON.stringify(publication.releaseContent)]),
    ...(publication.releaseIntent === undefined
      ? []
      : ['--release-intent', JSON.stringify(publication.releaseIntent)]),
    ...(publication.actor === undefined
      ? []
      : ['--actor', JSON.stringify(publication.actor)]),
    ...(publication.attemptNumber === undefined
      ? []
      : ['--attempt-number', String(publication.attemptNumber)]),
    ...(cwd === null ? [] : ['--cwd', cwd]),
    '--stage',
    transition.stage,
    '--state',
    transition.state,
    ...(transition.durationMs === null
      ? []
      : ['--duration-ms', String(Math.round(transition.durationMs))]),
    ...(transition.transitionKey === undefined
      ? []
      : ['--transition-key', transition.transitionKey]),
    ...(transition.detail === undefined ? [] : ['--detail', transition.detail]),
    ...(publication.ciUrl === null ? [] : ['--ci-url', publication.ciUrl]),
    ...(publication.releaseUrl === null ? [] : ['--release-url', publication.releaseUrl]),
  ];
}

export type PublicationJournalSpawn = (argv: readonly string[]) => Promise<{
  exitCode: number | null;
  stderr: string;
}>;

/** How long one journal write may take before it is treated as a refusal. */
export const PUBLICATION_JOURNAL_TIMEOUT_MS = 10_000;

/** A journal write is a line of text; its diagnostic is a short one. */
const PUBLICATION_JOURNAL_MAX_OUTPUT_BYTES = 65_536;

const spawnPublicationObserve: PublicationJournalSpawn = async (argv) => {
  const [command, ...args] = argv;
  if (command === undefined) throw new Error('publication-journal-command-empty');
  try {
    const result = await runFiniteCommand({
      argv: [command, ...args],
      environment: ambientEnvironmentWithoutInspector(await publisherEnvironment()),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: PUBLICATION_JOURNAL_MAX_OUTPUT_BYTES } },
      timeoutMs: PUBLICATION_JOURNAL_TIMEOUT_MS,
    });
    return {
      exitCode: result.exitCode,
      stderr: commandText(result, 'stderr', { trim: false, invalid: 'replace' }),
    };
  } catch (error) {
    /* A write that outlived its bound was killed, which the ledger reads as a refusal. */
    if (overranCommandBound(error, 'timeout')) return { exitCode: null, stderr: '' };
    throw error;
  }
};

/**
 * Write transitions by calling the journal command.
 *
 * One retry, and only one: the writer is idempotent per transition — the event
 * id is a digest of the run, the stage, the state and the ordinal — so a second
 * call can fill a gap left by a transient failure and can never append a
 * duplicate. A third would only lengthen a release nobody is watching.
 */
export function commandPublicationJournal(
  input: { command?: string; spawn?: PublicationJournalSpawn } = {},
): PublicationConductorJournal {
  const command = input.command ?? 'publication-observe';
  const spawn = input.spawn ?? spawnPublicationObserve;
  return async (publication, transition) => {
    let detail = '';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await spawn(
        publicationObserveArgv(publication, transition, command),
      );
      if (result.exitCode === 0) return null;
      detail = `exit ${result.exitCode ?? 'killed'}: ${result.stderr.trim().slice(-300)}`;
    }
    return detail;
  };
}

/**
 * The stages a run executes, starting at a named one.
 *
 * A resumed run declares only the stages it will actually run. Declaring all of
 * them would put stages in the ledger that this invocation never touches, and
 * the reader would show a run stuck before its first step forever.
 */
export function conductedStagesFrom<T extends { readonly name: string }>(
  stages: readonly T[],
  from?: string,
): T[] {
  if (from === undefined) return [...stages];
  const index = stages.findIndex((stage) => stage.name === from);
  if (index < 0)
    throw new Error(
      `unknown stage ${from}; stages are ${stages.map((stage) => stage.name).join(', ')}`,
    );
  return stages.slice(index);
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Run the stages in order and write their transitions.
 *
 * The declaration is validated before the first stage runs, not as each
 * transition is written: a run refused half way through has already published
 * something, and the refusal it deserved was available before it started.
 */
export async function conductPublication(input: {
  publication: ConductedPublication;
  stages: readonly ConductedStage[];
  journal: PublicationConductorJournal;
  report: (line: string) => void;
  /** Injected so a test measures durations without waiting for them. */
  clock?: () => number;
}): Promise<ConductedOutcome> {
  const { publication, stages, journal, report } = input;
  const clock = input.clock ?? (() => performance.now());
  PublicationConductorIdentitySchema.parse(publication.identity);
  const releaseContent =
    publication.releaseContent ??
    (publication.repositoryRoot
      ? await readDeclaredReleaseContent({
          repositoryRoot: publication.repositoryRoot,
          sha: publication.sha,
          ...(publication.repositoryId === undefined
            ? {}
            : { repositoryId: publication.repositoryId }),
        })
      : undefined);
  if (releaseContent) {
    assertReleaseContentIdentity(releaseContent, {
      sha: publication.sha,
      version: publication.version,
    });
    assertReleaseContentNotes(releaseContent);
  }
  if (publication.repositoryRoot !== undefined) {
    await assertPublicationProjectMatchesRepository({
      repositoryRoot: publication.repositoryRoot,
      projectId: publication.identity.projectId,
      sha: publication.sha,
      ...(publication.repositoryId === undefined
        ? {}
        : { repositoryId: publication.repositoryId }),
      ...(releaseContent === undefined ? {} : { releaseContent }),
    });
  }
  PublicationPlannedStagesSchema.parse([...publication.stages]);
  if (
    stages.length === 0 ||
    stages.map((stage) => stage.name).join(',') !== publication.stages.join(',')
  )
    throw new Error(
      'a publication declares exactly the stages it runs, and at least one',
    );
  const actor = publication.actor ?? (await resolveActorAsync());
  const cwd =
    publication.cwd === null
      ? null
      : (explicitPublicationCwd(publication) ?? resolveRunCwd());
  let journalFailures = 0;
  const durations: Record<string, number> = {};
  const record = async (transition: ConductedTransition) => {
    const failure = await journal(
      {
        ...publication,
        actor,
        ...(cwd === null ? {} : { cwd }),
        ...(releaseContent ? { releaseContent } : {}),
      },
      transition,
    );
    if (failure === null) return;
    journalFailures += 1;
    report(`journal did not record ${transition.stage} ${transition.state}: ${failure}`);
  };
  for (const [index, stage] of stages.entries()) {
    await record({ stage: stage.name, state: 'running', durationMs: null });
    report(`${stage.name} running`);
    const began = clock();
    try {
      await stage.run();
    } catch (error) {
      const durationMs = Math.round(clock() - began);
      durations[stage.name] = durationMs;
      await record({
        stage: stage.name,
        state: 'failed',
        durationMs,
        detail: publicationFailureDetail(message(error)),
      });
      report(`${stage.name} failed after ${durationMs} ms: ${message(error)}`);
      return { state: 'failed', failedStage: stage.name, journalFailures, durations };
    }
    const durationMs = Math.round(clock() - began);
    durations[stage.name] = durationMs;
    report(`${stage.name} done in ${durationMs} ms`);
    if (index === stages.length - 1)
      await record({ stage: stage.name, state: 'verified', durationMs });
    else
      await record({
        stage: stage.name,
        state: 'running',
        durationMs,
        transitionKey: 'stage-completed',
      });
  }
  return { state: 'verified', failedStage: null, journalFailures, durations };
}
